import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Db } from "../db/index.ts";
import { allowedSignInRole, getUserById, normaliseEmail } from "../domain/users.ts";
import { listMemberships, revokeExpiredChapterMemberships } from "../domain/chapter-memberships.ts";
import { esc, layout, type BrandMode } from "./html.ts";

/**
 * The web server: node:http, server-rendered HTML, no dependencies.
 *
 * Auth is deliberately small. Two people sign in with a shared secret held in
 * the environment; chapters never sign in at all, they hold an unguessable
 * read-only link. The design calls for Google OAuth or passkeys eventually —
 * this is the boring version that works today and can be swapped without
 * touching any route.
 */

export type StaffRole = "treasurer" | "president" | "director";
export type Role = StaffRole | "chapter_leader";
export type Access = "treasurer" | "president" | "director" | "authenticated" | "chapter" | "chapter_member" | "public";
export type SessionIdentity = {
  readonly role: Role;
  readonly userId: number | undefined;
  readonly email: string;
  readonly name: string;
  readonly authMethod: "google" | "password";
  readonly recoverySessionId?: string;
  /** Set only after a signed session has been verified; used for recent-auth controls. */
  readonly authenticatedAt?: number;
};

export type Ctx = {
  readonly db: Db;
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly params: Readonly<Record<string, string>>;
  readonly query: URLSearchParams;
  readonly identity: SessionIdentity | undefined;
  readonly role: Role | undefined;
  /** Trusted audit label derived from the signed session, never a form field. */
  readonly actor: string | undefined;
  /** Chapter id, when the request arrived on a chapter portal token. */
  readonly chapterId: string | undefined;
  form(): Promise<Record<string, string>>;
  /** Exact request bytes for a provider-signed webhook. */
  rawBody(): Promise<Buffer>;
  /** Validate a parsed multipart form against the synchroniser token. */
  validateCsrf(form: Readonly<Record<string, string>>): void;
  html(markup: string, status?: number): void;
  redirect(location: string): void;
  text(body: string, status?: number): void;
};

export type Route = {
  readonly method: "GET" | "POST";
  /** Path pattern; ":name" segments become ctx.params.name. */
  readonly path: string;
  readonly access: Access;
  /** Exempts only this route from browser-origin CSRF; handler must verify a provider signature. */
  readonly signedWebhook?: true;
  readonly handle: (ctx: Ctx) => void | Promise<void>;
};

const SESSION_COOKIE = "rt_session";
const CSRF_COOKIE = "rt_csrf";
const MAX_BODY_BYTES = 2_000_000;

class CsrfError extends Error {}

let secret = process.env["RAISE_SECRET"] ?? "";
if (secret === "") {
  secret = randomBytes(32).toString("hex");
  console.warn("RAISE_SECRET is not set — using a random one. Sign-ins will not survive a restart.");
}

export function startServer(db: Db, routes: readonly Route[], port: number): void {
  const server = createServer((req, res) => {
    handle(db, routes, req, res).catch((error: unknown) => {
      const expired = error instanceof CsrfError;
      // An error that reaches here escaped its page handler, so it is a fault
      // rather than a validation message: its text is written for a developer
      // reading logs, and can carry SQL or internal identifiers. Chapter
      // leaders and officers see a reference to quote instead; the detail goes
      // to the server log against the same reference. An expired form is the
      // one case where the message really is for the reader.
      const reference = requestId(req);
      console.error(`[error] reference=${reference} path=${(req.url ?? "").split("?")[0]}`, error);
      if (!res.headersSent) res.writeHead(expired ? 403 : 500, securityHeaders("text/html; charset=utf-8"));
      const detail = expired
        ? esc(error instanceof Error ? error.message : String(error))
        : `Something went wrong and nothing was saved. Quote reference <code>${esc(reference)}</code> if you report it.`;
      res.end(
        layout({
          title: expired ? "This form has expired" : "Something went wrong",
          body: `<div class="banner bad"><p>${detail}</p><p class="muted">Nothing was saved. <a href="${esc((req.url ?? "/").split("?")[0] ?? "/")}">Return to a fresh page</a> and try again.</p></div>`,
          brand: brandForIdentity(identityFromRequest(db, req)),
        }),
      );
    });
  });
  server.listen(port, () => {
    console.log(`Raise Treasury on http://localhost:${port}`);
  });
}

async function handle(
  db: Db,
  routes: readonly Route[],
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const method = req.method === "POST" ? "POST" : "GET";

  for (const route of routes) {
    if (route.method !== method) continue;
    const params = matchPath(route.path, url.pathname);
    if (params === undefined) continue;

    const ctx = makeCtx(db, req, res, params, url);

    if (route.access !== "public" && route.access !== "chapter" && ctx.identity === undefined) {
      redirect(res, `/login?next=${encodeURIComponent(url.pathname)}`);
      return;
    }
    if (!hasAccess(route.access, ctx.identity)) {
      forbidden(res, brandForIdentity(ctx.identity));
      return;
    }
    if (route.access === "chapter" && ctx.chapterId === undefined && ctx.role === undefined) {
      notFound(res, brandForIdentity(ctx.identity));
      return;
    }

    if (method === "POST" && route.signedWebhook !== true && !validRequestOrigin(req)) {
      // Some privacy-focused Chromium/WebKit configurations replace a normal
      // page Origin with an opaque or extension origin. A host-only SameSite
      // cookie plus the matching synchroniser field is the authoritative CSRF
      // proof, so let the route validate that pair when the cookie is present.
      // A cross-site POST cannot supply this host-only cookie and is stopped.
      if (!hasCsrfCookie(req)) {
        logCsrfFailure(req, "origin_mismatch");
        res.writeHead(403, securityHeaders("text/html; charset=utf-8"));
        res.end(layout({
          title: "Open a fresh page",
          body: `<div class="banner bad"><p>This request could not be verified.</p><p><a href="${esc(url.pathname)}">Return to the page</a> and try again.</p></div>`,
          brand: brandForIdentity(ctx.identity),
        }));
        return;
      }
      logCsrfOriginFallback(req);
    }

    await route.handle(ctx);
    return;
  }

  notFound(res, brandForIdentity(identityFromRequest(db, req)));
}

function makeCtx(
  db: Db,
  req: IncomingMessage,
  res: ServerResponse,
  params: Record<string, string>,
  url: URL,
): Ctx {
  const cookies = parseCookies(req.headers.cookie ?? "");
  const identity = resolveSessionIdentity(db, verifySession(cookies[SESSION_COOKIE] ?? ""));
  const role = identity?.role;
  const suppliedCsrf = cookies[CSRF_COOKIE] ?? "";
  const csrfToken = /^[A-Za-z0-9_-]{32,}$/.test(suppliedCsrf) ? suppliedCsrf : randomBytes(32).toString("base64url");
  const csrfCookieNeeded = csrfToken !== suppliedCsrf;

  function validateCsrf(form: Readonly<Record<string, string>>): void {
    const submitted = form["_csrf"] ?? "";
    if (suppliedCsrf === "") {
      logCsrfFailure(req, "missing_token");
      throw new CsrfError("This form has expired. Open a fresh page and try again.");
    }
    if (!validCsrfToken(suppliedCsrf, submitted)) {
      logCsrfFailure(req, "token_mismatch");
      throw new CsrfError("This form has expired. Open a fresh page and try again.");
    }
  }

  // A chapter portal link carries its token in the path, so the token itself
  // is resolved by the portal route rather than here.
  return {
    db,
    req,
    res,
    params,
    query: url.searchParams,
    identity,
    role,
    actor: identity === undefined ? undefined : auditActor(identity),
    chapterId: undefined,
    async form() {
      const form = parseForm((await readBody(req)).toString("utf8"));
      validateCsrf(form);
      return form;
    },
    rawBody() {
      return readBody(req);
    },
    validateCsrf,
    html(markup, status = 200) {
      if (csrfCookieNeeded) appendSetCookie(res, csrfCookie(csrfToken));
      res.writeHead(status, securityHeaders("text/html; charset=utf-8"));
      res.end(injectCsrfFields(markup, csrfToken));
    },
    redirect(location) {
      redirect(res, location);
    },
    text(body, status = 200) {
      res.writeHead(status, securityHeaders("text/plain; charset=utf-8"));
      res.end(body);
    },
  };
}

/** Pure synchroniser-token check, exported so expiry and mismatch stay covered. */
export function validCsrfToken(cookieToken: string, submittedToken: string): boolean {
  if (!/^[A-Za-z0-9_-]{32,}$/.test(cookieToken)) return false;
  return safeEqual(cookieToken, submittedToken);
}

export function hasCsrfCookie(req: IncomingMessage): boolean {
  const token = parseCookies(req.headers.cookie ?? "")[CSRF_COOKIE] ?? "";
  return /^[A-Za-z0-9_-]{32,}$/.test(token);
}

// ------------------------------------------------------------------ routing

function matchPath(pattern: string, pathname: string): Record<string, string> | undefined {
  const patternParts = pattern.split("/").filter((part) => part !== "");
  const pathParts = pathname.split("/").filter((part) => part !== "");
  if (patternParts.length !== pathParts.length) return undefined;

  const params: Record<string, string> = {};
  for (let index = 0; index < patternParts.length; index += 1) {
    const expected = patternParts[index]!;
    const actual = pathParts[index]!;
    if (expected.startsWith(":")) {
      params[expected.slice(1)] = decodeURIComponent(actual);
    } else if (expected !== actual) {
      return undefined;
    }
  }
  return params;
}

function notFound(res: ServerResponse, brand: BrandMode = "raise"): void {
  res.writeHead(404, securityHeaders("text/html; charset=utf-8"));
  res.end(
    layout({
      title: "Not found",
      // A dead end with no way out strands anyone who follows a stale link, so
      // this offers the two doors that work whoever you are signed in as.
      body:
        `<p class="empty">That page does not exist. It may have been a link from an older version of the site.</p>` +
        `<p class="actions"><a class="button" href="/">Go to the overview</a><a class="button secondary-link" href="/help">Get help</a></p>`,
      brand,
    }),
  );
}

function forbidden(res: ServerResponse, brand: BrandMode = "raise"): void {
  res.writeHead(403, securityHeaders("text/html; charset=utf-8"));
  res.end(
    layout({
      title: "Not authorised",
      body:
        `<div class="banner bad"><p>Your signed-in role does not have access to this page.</p></div>` +
        `<p class="actions"><a class="button" href="/">Go to your overview</a><a class="button secondary-link" href="/logout">Sign in as someone else</a></p>`,
      brand,
    }),
  );
}

function brandForIdentity(identity: SessionIdentity | undefined): BrandMode {
  return identity?.role === "treasurer" || identity?.role === "president" || identity?.role === "director" ? "dual" : "raise";
}

function identityFromRequest(db: Db, req: IncomingMessage): SessionIdentity | undefined {
  try {
    const cookies = parseCookies(req.headers.cookie ?? "");
    return resolveSessionIdentity(db, verifySession(cookies[SESSION_COOKIE] ?? ""));
  } catch {
    return undefined;
  }
}

function redirect(res: ServerResponse, location: string): void {
  res.writeHead(303, { ...securityHeaders("text/plain; charset=utf-8"), location });
  res.end();
}

// --------------------------------------------------------------------- body

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new Error("Upload is too large (limit 2 MB).");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function parseForm(body: string): Record<string, string> {
  const params = new URLSearchParams(body);
  const form: Record<string, string> = {};
  let fields = 0;
  for (const [key, value] of params) {
    fields += 1;
    if (fields > 100) throw new Error("Form has too many fields.");
    if (key.length > 100) throw new Error("Form field name is too long.");
    const limit = key === "csv" ? MAX_BODY_BYTES : 10_000;
    if (value.length > limit) throw new Error(`Form field ${key} is too long.`);
    form[key] = value;
  }
  return form;
}

// --------------------------------------------------------------------- auth

type SessionPayload = SessionIdentity & { readonly version: 1; readonly issuedAt: number };

export function signSession(identity: SessionIdentity): string {
  const payload: SessionPayload = { version: 1, issuedAt: Date.now(), ...identity };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${encoded}.${createHmac("sha256", secret).update(encoded).digest("hex")}`;
}

export function verifySession(token: string): SessionIdentity | undefined {
  const parts = token.split(".");
  if (parts.length !== 2) return undefined;
  const [encoded = "", signature = ""] = parts;
  const expected = createHmac("sha256", secret).update(encoded).digest("hex");
  if (!safeEqual(signature, expected)) return undefined;
  let payload: SessionPayload;
  try {
    payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as SessionPayload;
  } catch {
    return undefined;
  }
  if (payload.version !== 1) return undefined;
  if (payload.role !== "treasurer" && payload.role !== "president" && payload.role !== "director" && payload.role !== "chapter_leader") return undefined;
  if (payload.authMethod !== "google" && payload.authMethod !== "password") return undefined;
  const maxAgeMs = payload.authMethod === "password" ? 15 * 60_000 : 30 * 86_400_000;
  if (!Number.isFinite(payload.issuedAt) || Date.now() - payload.issuedAt > maxAgeMs) return undefined;
  if (payload.issuedAt > Date.now() + 60_000) return undefined;
  return {
    role: payload.role,
    userId: Number.isInteger(payload.userId) ? payload.userId : undefined,
    email: typeof payload.email === "string" ? payload.email : "",
    name: typeof payload.name === "string" ? payload.name : "",
    authMethod: payload.authMethod,
    authenticatedAt: payload.issuedAt,
    ...(typeof payload.recoverySessionId === "string" ? { recoverySessionId: payload.recoverySessionId } : {}),
  };
}

export function sessionCookie(token: string, maxAgeSeconds = 30 * 86_400): string {
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}${
    process.env["NODE_ENV"] === "production" ? "; Secure" : ""
  }`;
}

export function clearedSessionCookie(): string {
  return `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${
    process.env["NODE_ENV"] === "production" ? "; Secure" : ""
  }`;
}

function csrfCookie(token: string): string {
  return `${CSRF_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/${
    process.env["NODE_ENV"] === "production" ? "; Secure" : ""
  }`;
}

function appendSetCookie(res: ServerResponse, cookie: string): void {
  const existing = res.getHeader("set-cookie");
  if (existing === undefined) res.setHeader("set-cookie", cookie);
  else if (Array.isArray(existing)) res.setHeader("set-cookie", [...existing.map(String), cookie]);
  else res.setHeader("set-cookie", [String(existing), cookie]);
}

function injectCsrfFields(markup: string, token: string): string {
  return markup.replace(
    /<form\b(?=[^>]*\bmethod=["']post["'])[^>]*>/gi,
    (tag) => `${tag}<input type="hidden" name="_csrf" value="${esc(token)}">`,
  );
}

export function hasAccess(access: Access, identity: SessionIdentity | undefined): boolean {
  if (access === "public" || access === "chapter") return true;
  if (identity === undefined) return false;
  // "authenticated" is the legacy name for national-team screens. Chapter
  // leaders have their own narrowly scoped access level and must never gain a
  // staff screen merely because they hold a valid session.
  if (access === "authenticated") return identity.role === "treasurer" || identity.role === "president" || identity.role === "director";
  if (access === "chapter_member") return identity.role === "chapter_leader";
  // A Director is a full operational fallback for the Treasurer. Director-only
  // routes remain Director-only because they represent the second signature,
  // not a broader set of screens.
  if (access === "treasurer") return identity.role === "treasurer" || identity.role === "director";
  if (access === "president") return identity.role === "president";
  return identity.role === "director";
}

/**
 * Re-check a Google session against the live allowlist on every request.
 * The signed cookie proves what was true at login; this makes a later
 * deactivation, demotion, rename or email mismatch take effect immediately
 * rather than leaving stale access alive for the cookie's 30-day lifetime.
 */
export function resolveSessionIdentity(
  db: Db,
  identity: SessionIdentity | undefined,
): SessionIdentity | undefined {
  if (identity === undefined) return undefined;
  if (identity.authMethod === "password") {
    if (identity.recoverySessionId === undefined) return undefined;
    const recovery = db.prepare(
      `SELECT role FROM recovery_sessions
        WHERE id=? AND revoked_at IS NULL AND expires_at>?`,
    ).get(identity.recoverySessionId, new Date().toISOString()) as { role: string } | undefined;
    if (recovery === undefined || recovery.role !== identity.role) return undefined;
    db.prepare("UPDATE recovery_sessions SET last_used_at=? WHERE id=?").run(new Date().toISOString(), identity.recoverySessionId);
    return identity;
  }
  if (identity.userId === undefined) return undefined;

  const user = getUserById(db, identity.userId);
  if (identity.role === "chapter_leader") {
    revokeExpiredChapterMemberships(db);
    if (user === undefined || !user.active || normaliseEmail(user.email) !== normaliseEmail(identity.email)) return undefined;
    if (listMemberships(db, { userId: user.id }).every((membership) => membership.revokedAt !== undefined)) return undefined;
    return {
      role: "chapter_leader", userId: user.id, email: user.email, name: user.name, authMethod: "google",
      ...(identity.authenticatedAt === undefined ? {} : { authenticatedAt: identity.authenticatedAt }),
    };
  }
  const role = allowedSignInRole(user);
  if (user === undefined || role === undefined) return undefined;
  if (normaliseEmail(user.email) !== normaliseEmail(identity.email)) return undefined;

  return {
    role,
    userId: user.id,
    email: user.email,
    name: user.name,
    authMethod: "google",
    ...(identity.authenticatedAt === undefined ? {} : { authenticatedAt: identity.authenticatedAt }),
  };
}

export function auditActor(identity: SessionIdentity): string {
  if (identity.name.trim() !== "" && identity.email.trim() !== "") {
    return `${identity.name.trim()} <${identity.email.trim()}>`;
  }
  if (identity.email.trim() !== "") return identity.email.trim();
  if (identity.role === "chapter_leader") return identity.email;
  if (identity.role === "treasurer") return "Treasurer password fallback";
  if (identity.role === "president") return "President recovery session";
  return "Director password fallback";
}

/**
 * Origin is an additional CSRF signal. A matching synchroniser token is still
 * required by `Ctx.form()` (or `Ctx.validateCsrf()` for multipart forms), so
 * WebKit requests that legitimately omit both headers remain safe.
 */
export function validRequestOrigin(req: IncomingMessage): boolean {
  const configuredOrigin = (process.env["RAISE_PUBLIC_URL"] ?? "").trim();
  if (configuredOrigin !== "") {
    let expected: string;
    try {
      expected = new URL(configuredOrigin).origin;
    } catch {
      return false;
    }
    const origin = req.headers.origin;
    if (typeof origin === "string" && origin !== "") return origin === expected;
    const referer = req.headers.referer;
    if (typeof referer === "string" && referer !== "") {
      try {
        return new URL(referer).origin === expected;
      } catch {
        return false;
      }
    }
    return true;
  }

  const host = req.headers.host ?? "";
  if (host === "") return false;
  const forwardedProto = req.headers["x-forwarded-proto"];
  const proto =
    typeof forwardedProto === "string" && forwardedProto !== ""
      ? (forwardedProto.split(",")[0] ?? "https").trim()
      : process.env["NODE_ENV"] === "production"
        ? "https"
        : "http";
  const expected = `${proto}://${host}`;
  const origin = req.headers.origin;
  if (typeof origin === "string" && origin !== "") return origin === expected;
  const referer = req.headers.referer;
  if (typeof referer === "string" && referer !== "") {
    try {
      return new URL(referer).origin === expected;
    } catch {
      return false;
    }
  }
  return true;
}

function logCsrfFailure(req: IncomingMessage, failure: "missing_token" | "token_mismatch" | "origin_mismatch"): void {
  const path = (req.url ?? "/").split("?")[0] ?? "/";
  console.warn(`[csrf] failure=${failure} path=${path} browser=${browserFamily(req)} request_id=${requestId(req)}`);
}

function requestId(req: IncomingMessage): string {
  const requestIdHeader = req.headers["x-request-id"];
  return typeof requestIdHeader === "string" ? requestIdHeader.slice(0, 100) : randomBytes(8).toString("hex");
}

function browserFamily(req: IncomingMessage): string {
  const agent = (req.headers["user-agent"] ?? "").toLowerCase();
  return agent.includes("webkit") && !agent.includes("chrome") ? "webkit" : agent.includes("chrome") ? "chromium" : agent.includes("firefox") ? "firefox" : "other";
}

function logCsrfOriginFallback(req: IncomingMessage): void {
  const path = (req.url ?? "/").split("?")[0] ?? "/";
  console.warn(`[csrf] note=origin_fallback path=${path} browser=${browserFamily(req)} request_id=${requestId(req)}`);
}

function securityHeaders(contentType: string): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": contentType,
    "cache-control": "no-store",
    "content-security-policy":
      "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; worker-src 'self' blob:; img-src 'self' data: blob:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
  };
  if (process.env["NODE_ENV"] === "production") {
    headers["strict-transport-security"] = "max-age=31536000; includeSubDomains";
  }
  return headers;
}

/** Checks a password from the environment. Absent password means sign-in is off. */
export function checkPassword(role: StaffRole, supplied: string): boolean {
  if (role === "president") return false;
  const expected =
    role === "treasurer" ? (process.env["RAISE_TREASURER_PASSWORD"] ?? "") : (process.env["RAISE_DIRECTOR_PASSWORD"] ?? "");
  if (expected === "") return false;
  return safeEqual(supplied, expected);
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function parseCookies(header: string): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    cookies[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return cookies;
}

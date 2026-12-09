import { randomBytes } from "node:crypto";
import type { Db } from "../../db/index.ts";
import {
  allowedSignInRole,
  getUserByEmail,
  getUserById,
  listUsers,
  normaliseEmail,
  recordLogin,
  upsertUser,
} from "../../domain/users.ts";
import {
  authorizeUrl,
  clearedOauthStateCookie,
  exchangeCode,
  googleConfigured,
  newOauthState,
  oauthStateCookieName,
  verifyIdToken,
  verifyOauthState,
} from "../oauth.ts";
import type { Ctx, Route } from "../server.ts";
import { checkPassword, clearedSessionCookie, sessionCookie, signSession, type StaffRole } from "../server.ts";
import { banner, brandForChapter, esc, layout, type BrandMode } from "../html.ts";
import { acceptInvitation, invitationByToken, listMemberships, markMembershipSignedIn, membershipState } from "../../domain/chapter-memberships.ts";

/**
 * Sign-in.
 *
 * Google OAuth is the primary path once Bill has created an OAuth client in
 * Google Cloud Console (see oauth.ts for why Google, and specifically why
 * NOT the Raise donations platform's API). Underneath it is the same
 * password form this replaced: it stays as a labelled fallback, because it
 * is how Bill gets in before a Google OAuth client exists, and the recovery
 * path if Google sign-in ever breaks.
 */

const NEXT_COOKIE = "rt_oauth_next";
const OAUTH_COOKIE_TTL_SECONDS = 600;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_FAILURE_LIMIT = 5;
const loginFailures = new Map<string, { count: number; firstAt: number }>();

function hasAnyPasswordConfigured(): boolean {
  return (
    (process.env["RAISE_TREASURER_PASSWORD"] ?? "") !== "" ||
    (process.env["RAISE_DIRECTOR_PASSWORD"] ?? "") !== ""
  );
}

function bootstrapEmail(): string {
  return (process.env["GOOGLE_BOOTSTRAP_EMAIL"] ?? "").trim();
}

/** Only ever redirect within this app — an open redirect is a real risk on a login form. */
export function safeNext(value: string | undefined): string {
  if (value === undefined || value === "") return "/";
  if (!value.startsWith("/") || value.startsWith("//") || /[\\\u0000-\u001f\u007f]/.test(value)) return "/";
  try {
    const parsed = new URL(value, "https://raise.invalid");
    const decodedPath = decodeURIComponent(parsed.pathname);
    if (parsed.origin !== "https://raise.invalid" || decodedPath.startsWith("//") || decodedPath.includes("\\") || /[\u0000-\u001f\u007f]/.test(decodedPath)) return "/";
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return "/";
  }
}

function nextCookie(next: string): string {
  return `${NEXT_COOKIE}=${encodeURIComponent(next)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${OAUTH_COOKIE_TTL_SECONDS}${secureCookieSuffix()}`;
}

function clearedNextCookie(): string {
  return `${NEXT_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureCookieSuffix()}`;
}

function secureCookieSuffix(): string {
  return process.env["NODE_ENV"] === "production" ? "; Secure" : "";
}

function landingForRole(next: string, _role: StaffRole): string {
  return next;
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

function maskedEmail(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  if (local === "" || domain === "") return "the invited Google account";
  return `${local.slice(0, 1)}${"•".repeat(Math.min(6, Math.max(2, local.length - 1)))}@${domain}`;
}

/**
 * The redirect URI Google sends the browser back to. Whatever this computes
 * to at runtime is exactly what must be registered in Google Cloud Console:
 * `<your address>/auth/google/callback`, as the README describes, for local
 * dev and production.
 */
function callbackUrl(ctx: Ctx): string {
  const publicUrl = (process.env["RAISE_PUBLIC_URL"] ?? "").trim();
  if (publicUrl !== "") return `${new URL(publicUrl).origin}/auth/google/callback`;
  const host = ctx.req.headers.host ?? "localhost";
  const forwardedProto = ctx.req.headers["x-forwarded-proto"];
  const proto =
    typeof forwardedProto === "string" && forwardedProto !== ""
      ? (forwardedProto.split(",")[0] ?? "https").trim()
      : host.startsWith("localhost") || host.startsWith("127.0.0.1")
        ? "http"
        : "https";
  return `${proto}://${host}/auth/google/callback`;
}

function loginKey(ctx: Ctx): string {
  const forwarded = ctx.req.headers["x-forwarded-for"];
  if (process.env["RAISE_TRUST_PROXY"] === "true" && typeof forwarded === "string" && forwarded !== "") {
    return (forwarded.split(",")[0] ?? "unknown").trim();
  }
  return ctx.req.socket.remoteAddress ?? "unknown";
}

function loginBlocked(key: string, now = Date.now()): boolean {
  const entry = loginFailures.get(key);
  if (entry === undefined) return false;
  if (now - entry.firstAt >= LOGIN_WINDOW_MS) {
    loginFailures.delete(key);
    return false;
  }
  return entry.count >= LOGIN_FAILURE_LIMIT;
}

function recordLoginFailure(key: string, now = Date.now()): void {
  const entry = loginFailures.get(key);
  if (entry === undefined || now - entry.firstAt >= LOGIN_WINDOW_MS) {
    loginFailures.set(key, { count: 1, firstAt: now });
  } else {
    loginFailures.set(key, { count: entry.count + 1, firstAt: entry.firstAt });
  }
  if (loginFailures.size > 10_000) {
    for (const [candidate, failure] of loginFailures) {
      if (now - failure.firstAt >= LOGIN_WINDOW_MS) loginFailures.delete(candidate);
    }
  }
}

function errorMessage(code: string | null): string | undefined {
  if (code === null || code === "") return undefined;
  if (code === "google_not_configured") return "Google sign-in is temporarily unavailable. Try the recovery sign-in.";
  if (code === "state_mismatch") return "Sign-in could not be verified (the request expired or was tampered with). Try again.";
  if (code === "not_authorised") return undefined; // handled by its own dedicated page, not a login banner
  return "Google sign-in failed. Try again, or use the recovery sign-in.";
}

export function brandForNext(db: Db, next: string): BrandMode {
  const chapterMatch = /^\/chapter\/([^/?#]+)/.exec(next);
  if (chapterMatch !== null) {
    try { return brandForChapter(decodeURIComponent(chapterMatch[1] ?? "")); } catch { return "raise"; }
  }
  const invitationMatch = /^\/invite\/([^/?#]+)/.exec(next);
  if (invitationMatch !== null) {
    const invitation = invitationByToken(db, invitationMatch[1] ?? "");
    if (invitation !== undefined) return brandForChapter(invitation.chapterId);
    return "raise";
  }
  try {
    const trainingChapter = new URL(next, "https://raise.invalid").searchParams.get("chapter");
    if (next.startsWith("/training")) return trainingChapter === null ? "raise" : brandForChapter(trainingChapter);
  } catch { /* safeNext has already constrained this to an internal path */ }
  // A bare or staff-route sign-in is the national entry point. Chapter links
  // above always carry their own trusted context.
  return "dual";
}

function loginPage(db: Db, options: { next: string; showPasswordError: boolean; oauthError: string | null; recovery?: boolean }): string {
  const configured = googleConfigured();
  const oauthMessage = errorMessage(options.oauthError);
  const recovery = options.recovery === true;
  const brand = brandForNext(db, options.next);
  const brandName = brand === "mwa" ? "May Week Alternative" : "Raise";

  const body = recovery ? `
    ${options.showPasswordError ? banner("bad", `<p>That password was not recognised. Try again.</p>`) : ""}
    <p class="subtitle">Use this only when Google sign-in is unavailable.</p>
    ${hasAnyPasswordConfigured() ? `
      <form method="post" action="/login">
        <label for="recovery-label">Your name or incident label</label>
        <input id="recovery-label" name="recoveryLabel" required minlength="3" maxlength="100" autocomplete="name">
        <label for="password">Recovery password</label>
        <input type="password" id="password" name="password" autocomplete="current-password" autofocus required>
        <input type="hidden" name="next" value="${esc(options.next)}">
        <div class="actions"><button type="submit">Sign in</button></div>
      </form>` : banner("bad", `<p>Recovery sign-in is unavailable. Contact another authorised finance team member.</p>`)}
    <p><a href="/login?next=${esc(encodeURIComponent(options.next))}">&larr; Back to Google sign-in</a></p>
  ` : `
    ${oauthMessage === undefined ? "" : banner("bad", `<p>${esc(oauthMessage)}</p>`)}
    <p>For authorised ${esc(brandName)} finance users.</p>
    ${configured ? `<p><a class="button" href="/auth/google?next=${esc(encodeURIComponent(options.next))}">Continue with Google</a></p>` : banner("warn", `<p>Google sign-in is temporarily unavailable.</p>`)}
    <p class="muted"><a href="/login/recovery?next=${esc(encodeURIComponent(options.next))}">Having trouble signing in?</a></p>
  `;

  return layout({ title: recovery ? "Recovery sign-in" : `Sign in to ${brandName}`, body, brand });
}

function notAuthorisedPage(): string {
  // Deliberately generic: this page must look identical whether the Google
  // account is unknown, inactive, or a viewer — it must never let a visitor
  // learn which of those is true.
  const body = `
    ${banner(
      "bad",
      `<p><strong>This Google account is not authorised for the Raise finance system.</strong></p>
       <p>Ask the Treasurer to add it to the allowlist if you believe this is a mistake.</p>`,
    )}
    <p><a href="/login">Back to sign in</a></p>
  `;
  return layout({ title: "Not authorised", body });
}

export const authRoutes: readonly Route[] = [
  {
    method: "GET",
    path: "/login",
    access: "public",
    handle(ctx) {
      const next = safeNext(ctx.query.get("next") ?? undefined);
      ctx.html(
        loginPage(ctx.db, { next, showPasswordError: false, oauthError: ctx.query.get("error") }),
      );
    },
  },
  {
    method: "GET",
    path: "/login/recovery",
    access: "public",
    handle(ctx) {
      const next = safeNext(ctx.query.get("next") ?? undefined);
      ctx.html(loginPage(ctx.db, { next, showPasswordError: false, oauthError: null, recovery: true }));
    },
  },
  {
    method: "POST",
    path: "/login",
    access: "public",
    async handle(ctx) {
      const key = loginKey(ctx);
      if (loginBlocked(key)) {
        ctx.html(
          loginPage(ctx.db, { next: "/", showPasswordError: true, oauthError: null, recovery: true }),
          429,
        );
        return;
      }
      const form = await ctx.form();
      const password = form["password"] ?? "";
      const recoveryLabel = (form["recoveryLabel"] ?? "").trim();
      const next = safeNext(form["next"]);

      let role: StaffRole | undefined;
      if (checkPassword("treasurer", password)) role = "treasurer";
      else if (checkPassword("director", password)) role = "director";

      if (role === undefined) {
        recordLoginFailure(key);
        // Never echo the submitted password back, even into the form field.
        ctx.html(loginPage(ctx.db, { next, showPasswordError: true, oauthError: null, recovery: true }), 401);
        return;
      }
      if (recoveryLabel.length < 3) {
        ctx.html(loginPage(ctx.db, { next, showPasswordError: true, oauthError: null, recovery: true }), 400);
        return;
      }

      loginFailures.delete(key);
      const recoverySessionId = randomBytes(32).toString("base64url");
      const createdAt = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
      ctx.db.prepare(
        `INSERT INTO recovery_sessions (id,role,label,created_at,expires_at)
         VALUES (?,?,?,?,?)`,
      ).run(recoverySessionId, role, recoveryLabel, createdAt, expiresAt);

      ctx.res.setHeader(
        "set-cookie",
        sessionCookie(
          signSession({ role, userId: undefined, email: "", name: recoveryLabel, authMethod: "password", recoverySessionId }),
          15 * 60,
        ),
      );
      ctx.redirect(landingForRole(next, role));
    },
  },
  {
    method: "GET",
    path: "/auth/google",
    access: "public",
    handle(ctx) {
      const next = safeNext(ctx.query.get("next") ?? undefined);

      if (!googleConfigured()) {
        ctx.redirect(`/login?error=google_not_configured&next=${encodeURIComponent(next)}`);
        return;
      }

      const { state, cookie } = newOauthState();
      ctx.res.setHeader("set-cookie", [cookie, nextCookie(next)]);
      ctx.redirect(authorizeUrl(callbackUrl(ctx), state));
    },
  },
  {
    method: "GET",
    path: "/auth/google/callback",
    access: "public",
    async handle(ctx) {
      const cookies = parseCookies(ctx.req.headers.cookie ?? "");
      const next = safeNext(cookies[NEXT_COOKIE]);
      const clearOauthCookies = [clearedOauthStateCookie(), clearedNextCookie()];

      if (!googleConfigured()) {
        ctx.res.setHeader("set-cookie", clearOauthCookies);
        ctx.redirect(`/login?error=google_not_configured&next=${encodeURIComponent(next)}`);
        return;
      }

      const googleError = ctx.query.get("error");
      if (googleError !== null && googleError !== "") {
        ctx.res.setHeader("set-cookie", clearOauthCookies);
        ctx.redirect(`/login?error=oauth_failed&next=${encodeURIComponent(next)}`);
        return;
      }

      const suppliedState = ctx.query.get("state") ?? undefined;
      if (!verifyOauthState(cookies[oauthStateCookieName()], suppliedState)) {
        ctx.res.setHeader("set-cookie", clearOauthCookies);
        ctx.redirect(`/login?error=state_mismatch&next=${encodeURIComponent(next)}`);
        return;
      }

      const code = ctx.query.get("code");
      if (code === null || code === "") {
        ctx.res.setHeader("set-cookie", clearOauthCookies);
        ctx.redirect(`/login?error=oauth_failed&next=${encodeURIComponent(next)}`);
        return;
      }

      let email: string;
      let name: string;
      let sub: string;
      try {
        const { idToken } = await exchangeCode(code, callbackUrl(ctx));
        const identity = await verifyIdToken(idToken);
        email = identity.email;
        name = identity.name;
        sub = identity.sub;
      } catch (error) {
        console.error("Google sign-in failed:", error);
        ctx.res.setHeader("set-cookie", clearOauthCookies);
        ctx.redirect(`/login?error=oauth_failed&next=${encodeURIComponent(next)}`);
        return;
      }

      // Bootstrap: an empty allowlist would otherwise mean nobody could ever
      // sign in. The one exception is the address named in
      // GOOGLE_BOOTSTRAP_EMAIL, on its first sign-in only.
      let user = getUserByEmail(ctx.db, email);
      if (user === undefined && listUsers(ctx.db).length === 0) {
        const configuredBootstrap = bootstrapEmail();
        if (configuredBootstrap !== "" && normaliseEmail(configuredBootstrap) === normaliseEmail(email)) {
          const id = upsertUser(ctx.db, { email, role: "treasurer", name });
          user = getUserById(ctx.db, id);
        }
      }

      const invitationMatch = /^\/invite\/([^/]+)$/.exec(next);
      let invitedChapterId: string | undefined;
      if (invitationMatch !== null) {
        const accepted = acceptInvitation(ctx.db, invitationMatch[1] ?? "", { email, name, googleSub: sub });
        if (accepted === undefined) {
          const invitation = invitationByToken(ctx.db, invitationMatch[1] ?? "");
          ctx.res.setHeader("set-cookie", clearOauthCookies);
          ctx.html(layout({ title: "Invitation unavailable", body: banner("bad", `<p>This invitation is invalid, expired, already used, or belongs to a different Google account.</p>`), ...(invitation === undefined ? {} : { brand: brandForChapter(invitation.chapterId) }) }), 403);
          return;
        }
        invitedChapterId = accepted.chapterId;
        user = getUserById(ctx.db, accepted.userId);
      }

      const role = allowedSignInRole(user);
      if (role === undefined && user !== undefined && user.active) {
        const memberships = listMemberships(ctx.db, { userId: user.id }).filter((membership) => membership.revokedAt === undefined);
        if (memberships.length > 0 && recordLogin(ctx.db, user.id, sub)) {
          const selected = memberships.find((membership) => membership.chapterId === invitedChapterId) ?? memberships[0]!;
          const active = membershipState(selected) === "active" || membershipState(selected) === "training_due";
          if (active) markMembershipSignedIn(ctx.db, user.id, selected.chapterId);
          ctx.res.setHeader("set-cookie", [
            ...clearOauthCookies,
            sessionCookie(signSession({ role: "chapter_leader", userId: user.id, email: user.email, name: user.name, authMethod: "google" })),
          ]);
          ctx.redirect(active ? `/chapter/${encodeURIComponent(selected.chapterId)}` : `/training?chapter=${encodeURIComponent(selected.chapterId)}`);
          return;
        }
      }
      if (role === undefined || user === undefined) {
        ctx.res.setHeader("set-cookie", clearOauthCookies);
        ctx.html(notAuthorisedPage(), 403);
        return;
      }

      if (!recordLogin(ctx.db, user.id, sub)) {
        ctx.res.setHeader("set-cookie", clearOauthCookies);
        ctx.html(notAuthorisedPage(), 403);
        return;
      }

      ctx.res.setHeader("set-cookie", [
        ...clearOauthCookies,
        sessionCookie(
          signSession({
            role,
            userId: user.id,
            email: user.email,
            name: user.name,
            authMethod: "google",
          }),
        ),
      ]);
      ctx.redirect(landingForRole(next, role));
    },
  },
  {
    method: "GET",
    path: "/invite/:token",
    access: "public",
    handle(ctx) {
      const token = ctx.params["token"] ?? "";
      const invitation = invitationByToken(ctx.db, token);
      const usable = invitation !== undefined && invitation.revokedAt === undefined && invitation.acceptedAt === undefined && invitation.expiresAt >= new Date().toISOString();
      if (!usable || invitation === undefined) {
        ctx.html(layout({ title: "Invitation unavailable", body: `${banner("bad", `<p>This invitation has expired or has already been used.</p>`)}<p>Ask the Treasurer for a new invitation.</p>` }), 410);
        return;
      }
      ctx.html(layout({
        title: `Join ${brandForChapter(invitation.chapterId) === "mwa" ? "May Week Alternative" : invitation.chapterName}`,
        subtitle: "Your private chapter finance portal",
        brand: brandForChapter(invitation.chapterId),
        body: `<p>Sign in with the invited Google account <strong>${esc(maskedEmail(invitation.email))}</strong>. If your training is not current, you’ll complete it next.</p>
          <p><a class="button" href="/auth/google?next=${encodeURIComponent(`/invite/${token}`)}">Continue with Google</a></p>
          <p class="muted">This one-time invitation expires in seven days.</p>`,
      }));
    },
  },
  {
    method: "POST",
    path: "/logout",
    access: "public",
    async handle(ctx) {
      await ctx.form();
      if (ctx.identity?.recoverySessionId !== undefined) {
        ctx.db.prepare("UPDATE recovery_sessions SET revoked_at=? WHERE id=? AND revoked_at IS NULL")
          .run(new Date().toISOString(), ctx.identity.recoverySessionId);
      }
      ctx.res.setHeader("set-cookie", clearedSessionCookie());
      ctx.redirect("/login");
    },
  },
];

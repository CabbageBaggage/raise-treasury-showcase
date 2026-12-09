import { createHmac, createPublicKey, createVerify, randomBytes, timingSafeEqual } from "node:crypto";
import type { JsonWebKey } from "node:crypto";

/**
 * Google OAuth 2.0 sign-in (authorization-code flow), zero dependencies.
 *
 * Why Google OAuth with our own allowlist (see ../domain/users.ts), and why
 * NOT the Raise donations platform's API: we deliberately do NOT call the Raise platform's API to authorise these logins.
 * The design is explicit that this system must not depend on that platform:
 * it is a separately maintained service, and a finance system that cannot be
 * signed into when someone else's API happens to be down is unusable.
 * Google's identity endpoints are the only external dependency here.
 *
 * verifyIdToken is the security-critical part of this file: it fetches
 * Google's public keys (JWKS), picks the right one by `kid`, and checks the
 * RS256 signature with node:crypto before trusting anything in the token. An
 * unverified-signature path here is a complete authentication bypass.
 */

const AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const JWKS_TTL_MS = 60 * 60 * 1000; // Google rotates keys rarely; an hour is generous but not stale.

const OAUTH_STATE_COOKIE = "rt_oauth_state";
const OAUTH_STATE_TTL_SECONDS = 10 * 60; // A login round trip through Google takes seconds, not minutes.

export type GoogleIdentity = {
  readonly email: string;
  readonly emailVerified: boolean;
  readonly sub: string;
  readonly name: string;
};

// ---------------------------------------------------------------- env / config

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") {
    throw new Error(`${name} is not set.`);
  }
  return value;
}

/** True once both Google OAuth environment variables are present. */
export function googleConfigured(): boolean {
  return (process.env["GOOGLE_CLIENT_ID"] ?? "").trim() !== "" && (process.env["GOOGLE_CLIENT_SECRET"] ?? "").trim() !== "";
}

// ------------------------------------------------------------------- authorize

/** The URL to send the browser to in order to start a Google sign-in. */
export function authorizeUrl(redirectUri: string, state: string): string {
  const clientId = requireEnv("GOOGLE_CLIENT_ID");
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid email profile");
  url.searchParams.set("access_type", "online");
  url.searchParams.set("prompt", "select_account");
  url.searchParams.set("state", state);
  return url.toString();
}

// -------------------------------------------------------------- code exchange

type TokenResponse = {
  readonly id_token?: string;
  readonly error?: string;
  readonly error_description?: string;
};

/** Exchanges an authorization code for an ID token. */
export async function exchangeCode(code: string, redirectUri: string): Promise<{ idToken: string }> {
  const clientId = requireEnv("GOOGLE_CLIENT_ID");
  const clientSecret = requireEnv("GOOGLE_CLIENT_SECRET");

  const body = new URLSearchParams({
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
  });

  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });

  const payload = (await response.json().catch(() => undefined)) as TokenResponse | undefined;

  if (!response.ok || payload?.id_token === undefined || payload.id_token === "") {
    const detail = payload?.error_description ?? payload?.error ?? `HTTP ${response.status}`;
    throw new Error(`Google token exchange failed: ${detail}`);
  }

  return { idToken: payload.id_token };
}

// -------------------------------------------------------------------- JWKS

type GoogleJwk = {
  readonly kty: string;
  readonly kid: string;
  readonly n: string;
  readonly e: string;
  readonly alg?: string;
  readonly use?: string;
};

let jwksCache: { readonly keys: readonly GoogleJwk[]; readonly fetchedAt: number } | undefined;

async function getJwks(): Promise<readonly GoogleJwk[]> {
  const now = Date.now();
  if (jwksCache !== undefined && now - jwksCache.fetchedAt < JWKS_TTL_MS) {
    return jwksCache.keys;
  }

  const response = await fetch(JWKS_URL);
  if (!response.ok) {
    throw new Error(`Failed to fetch Google's signing keys (JWKS): HTTP ${response.status}.`);
  }
  const body = (await response.json()) as { keys?: readonly GoogleJwk[] };
  const keys = body.keys ?? [];
  jwksCache = { keys, fetchedAt: now };
  return keys;
}

/** Exposed for tests only, so each test can serve a fresh JWKS without waiting an hour. */
export function resetJwksCacheForTests(): void {
  jwksCache = undefined;
}

// -------------------------------------------------------------- id token verify

type IdTokenHeader = {
  readonly alg?: string;
  readonly kid?: string;
};

type IdTokenPayload = {
  readonly iss?: string;
  readonly aud?: string;
  readonly exp?: number;
  readonly email?: string;
  readonly email_verified?: boolean;
  readonly sub?: string;
  readonly name?: string;
};

function base64urlDecode(part: string): Buffer {
  return Buffer.from(part, "base64url");
}

function parseJsonPart<T>(part: string, what: string): T {
  try {
    return JSON.parse(base64urlDecode(part).toString("utf8")) as T;
  } catch {
    throw new Error(`ID token ${what} is not valid base64url-encoded JSON.`);
  }
}

/**
 * Verifies a Google ID token PROPERLY: fetches Google's JWKS, picks the key
 * by `kid`, and checks the RS256 signature with node:crypto — this is not a
 * decode-and-trust. Every rejection throws a clear, specific error so a
 * caller (and a test) can tell exactly which check failed.
 */
export async function verifyIdToken(idToken: string): Promise<GoogleIdentity> {
  const parts = idToken.split(".");
  if (parts.length !== 3) {
    throw new Error("ID token is malformed: expected three dot-separated parts (header.payload.signature).");
  }
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];

  const header = parseJsonPart<IdTokenHeader>(headerPart, "header");
  const payload = parseJsonPart<IdTokenPayload>(payloadPart, "payload");

  // Reject anything but RS256 up front. This is what stops an "alg: none" (or
  // HS256-confusion) token dead — we never even look for a signature to
  // check against an attacker-chosen algorithm.
  if (header.alg !== "RS256") {
    throw new Error(`ID token rejected: unsupported algorithm "${String(header.alg)}" (only RS256 is accepted).`);
  }
  if (header.kid === undefined || header.kid === "") {
    throw new Error("ID token rejected: header has no key id (kid).");
  }

  const jwks = await getJwks();
  const jwk = jwks.find((key) => key.kid === header.kid);
  if (jwk === undefined) {
    throw new Error(`ID token rejected: no Google signing key found for kid "${header.kid}".`);
  }

  const publicKey = createPublicKey({ key: jwk as unknown as JsonWebKey, format: "jwk" });
  const signingInput = `${headerPart}.${payloadPart}`;
  const signature = base64urlDecode(signaturePart);

  const verifier = createVerify("RSA-SHA256");
  verifier.update(signingInput);
  verifier.end();
  const validSignature = verifier.verify(publicKey, signature);
  if (!validSignature) {
    throw new Error("ID token rejected: signature verification failed.");
  }

  if (payload.iss !== "https://accounts.google.com" && payload.iss !== "accounts.google.com") {
    throw new Error(`ID token rejected: unexpected issuer "${String(payload.iss)}".`);
  }

  const expectedAudience = requireEnv("GOOGLE_CLIENT_ID");
  if (payload.aud !== expectedAudience) {
    throw new Error("ID token rejected: audience does not match this app's GOOGLE_CLIENT_ID.");
  }

  if (typeof payload.exp !== "number" || payload.exp <= Math.floor(Date.now() / 1000)) {
    throw new Error("ID token rejected: expired.");
  }

  if (payload.email_verified !== true) {
    throw new Error("ID token rejected: email is not verified by Google.");
  }
  if (payload.email === undefined || payload.email === "") {
    throw new Error("ID token rejected: no email claim.");
  }
  if (payload.sub === undefined || payload.sub === "") {
    throw new Error("ID token rejected: no sub claim.");
  }

  return { email: payload.email, emailVerified: true, sub: payload.sub, name: payload.name ?? "" };
}

// --------------------------------------------------------------- CSRF state

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

// A per-process fallback, exactly like server.ts's RAISE_SECRET fallback: the
// state cookie only needs to be internally consistent for the few seconds of
// one login round trip, so a secret that does not survive a restart is fine.
let stateSecret = process.env["RAISE_SECRET"] ?? "";
if (stateSecret === "") {
  stateSecret = randomBytes(32).toString("hex");
}

/** A fresh random state value, plus the Set-Cookie header that carries its signature. */
export function newOauthState(): { readonly state: string; readonly cookie: string } {
  const state = randomBytes(24).toString("hex");
  const signature = createHmac("sha256", stateSecret).update(state).digest("hex");
  const cookieValue = `${state}.${signature}`;
  return {
    state,
    cookie: `${OAUTH_STATE_COOKIE}=${cookieValue}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${OAUTH_STATE_TTL_SECONDS}${secureCookieSuffix()}`,
  };
}

export function clearedOauthStateCookie(): string {
  return `${OAUTH_STATE_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureCookieSuffix()}`;
}

function secureCookieSuffix(): string {
  return process.env["NODE_ENV"] === "production" ? "; Secure" : "";
}

export function oauthStateCookieName(): string {
  return OAUTH_STATE_COOKIE;
}

/**
 * Checks the state returned by Google against the signed cookie set before
 * the redirect. A missing cookie, a bad signature, or a mismatched value are
 * all rejected the same way — this is the CSRF guard on the callback.
 */
export function verifyOauthState(cookieValue: string | undefined, suppliedState: string | undefined): boolean {
  if (cookieValue === undefined || cookieValue === "" || suppliedState === undefined || suppliedState === "") {
    return false;
  }
  const dot = cookieValue.indexOf(".");
  if (dot === -1) return false;
  const state = cookieValue.slice(0, dot);
  const signature = cookieValue.slice(dot + 1);

  const expectedSignature = createHmac("sha256", stateSecret).update(state).digest("hex");
  if (!safeEqual(signature, expectedSignature)) return false;

  return safeEqual(state, suppliedState);
}

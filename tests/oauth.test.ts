import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import {
  authorizeUrl,
  googleConfigured,
  newOauthState,
  resetJwksCacheForTests,
  verifyIdToken,
  verifyOauthState,
} from "../src/web/oauth.ts";

const CLIENT_ID = "test-client-id.apps.googleusercontent.com";

// ------------------------------------------------------------- test helpers

function base64url(input: Buffer | string): string {
  const buffer = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buffer.toString("base64url");
}

type Jwk = { readonly kty: string; readonly n: string; readonly e: string; readonly kid: string; readonly alg: string };

function makeKeyPair(kid: string): { readonly kid: string; readonly privateKey: KeyObject; readonly jwk: Jwk } {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = publicKey.export({ format: "jwk" }) as { kty: string; n: string; e: string };
  return { kid, privateKey, jwk: { ...jwk, kid, alg: "RS256" } };
}

function signToken(options: {
  readonly kid?: string;
  readonly payload: Record<string, unknown>;
  readonly privateKey?: KeyObject;
  readonly alg?: string;
  readonly corruptSignature?: boolean;
  readonly omitSignature?: boolean;
}): string {
  const header: Record<string, unknown> = { alg: options.alg ?? "RS256", typ: "JWT" };
  if (options.kid !== undefined) header["kid"] = options.kid;

  const headerPart = base64url(JSON.stringify(header));
  const payloadPart = base64url(JSON.stringify(options.payload));
  const signingInput = `${headerPart}.${payloadPart}`;

  if (options.omitSignature === true) {
    return `${signingInput}.`;
  }
  if (options.privateKey === undefined) {
    throw new Error("test helper: privateKey is required unless omitSignature is set");
  }

  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  let signature = signer.sign(options.privateKey);
  if (options.corruptSignature === true) {
    signature = Buffer.from(signature);
    signature[0] = (signature[0] ?? 0) ^ 0xff;
  }
  return `${signingInput}.${base64url(signature)}`;
}

function validPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: "https://accounts.google.com",
    aud: CLIENT_ID,
    exp: now + 3600,
    iat: now,
    email: "bill@example.com",
    email_verified: true,
    sub: "1234567890",
    name: "Sam Patel",
    ...overrides,
  };
}

/** Extracts "name=value" (before the first ";") from a Set-Cookie header string. */
function cookieValue(setCookieHeader: string, name: string): string {
  const first = setCookieHeader.split(";")[0] ?? "";
  const prefix = `${name}=`;
  if (!first.startsWith(prefix)) throw new Error(`Expected cookie ${name} in ${setCookieHeader}`);
  return first.slice(prefix.length);
}

// -------------------------------------------------------------------- fetch stub

let originalFetch: typeof fetch;
let servedJwks: { keys: readonly Jwk[] };

beforeEach(() => {
  originalFetch = globalThis.fetch;
  resetJwksCacheForTests();
  process.env["GOOGLE_CLIENT_ID"] = CLIENT_ID;
  servedJwks = { keys: [] };
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(servedJwks), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  delete process.env["GOOGLE_CLIENT_ID"];
  resetJwksCacheForTests();
});

// ------------------------------------------------------------------------ tests

describe("verifyIdToken — the security-critical path", () => {
  test("a validly signed token verifies and returns the identity", async () => {
    const key = makeKeyPair("kid-1");
    servedJwks = { keys: [key.jwk] };
    const token = signToken({ kid: "kid-1", payload: validPayload(), privateKey: key.privateKey });

    const identity = await verifyIdToken(token);
    assert.equal(identity.email, "bill@example.com");
    assert.equal(identity.emailVerified, true);
    assert.equal(identity.sub, "1234567890");
    assert.equal(identity.name, "Sam Patel");
  });

  test("rejects a bad signature", async () => {
    const key = makeKeyPair("kid-1");
    servedJwks = { keys: [key.jwk] };
    const token = signToken({
      kid: "kid-1",
      payload: validPayload(),
      privateKey: key.privateKey,
      corruptSignature: true,
    });

    await assert.rejects(() => verifyIdToken(token), /signature verification failed/);
  });

  test("rejects a token signed by a different key than the one on file for that kid", async () => {
    const legitimate = makeKeyPair("kid-1");
    const attacker = makeKeyPair("kid-1"); // a different keypair, claiming the same kid
    // Only the legitimate public key is ever served under kid-1.
    servedJwks = { keys: [legitimate.jwk] };

    const token = signToken({ kid: "kid-1", payload: validPayload(), privateKey: attacker.privateKey });

    await assert.rejects(() => verifyIdToken(token), /signature verification failed/);
  });

  test("rejects a wrong aud", async () => {
    const key = makeKeyPair("kid-1");
    servedJwks = { keys: [key.jwk] };
    const token = signToken({
      kid: "kid-1",
      payload: validPayload({ aud: "some-other-client-id" }),
      privateKey: key.privateKey,
    });

    await assert.rejects(() => verifyIdToken(token), /audience/);
  });

  test("rejects a wrong iss", async () => {
    const key = makeKeyPair("kid-1");
    servedJwks = { keys: [key.jwk] };
    const token = signToken({
      kid: "kid-1",
      payload: validPayload({ iss: "https://not-google.example.com" }),
      privateKey: key.privateKey,
    });

    await assert.rejects(() => verifyIdToken(token), /issuer/);
  });

  test("rejects an expired exp", async () => {
    const key = makeKeyPair("kid-1");
    servedJwks = { keys: [key.jwk] };
    const token = signToken({
      kid: "kid-1",
      payload: validPayload({ exp: Math.floor(Date.now() / 1000) - 10 }),
      privateKey: key.privateKey,
    });

    await assert.rejects(() => verifyIdToken(token), /expired/);
  });

  test("rejects email_verified: false", async () => {
    const key = makeKeyPair("kid-1");
    servedJwks = { keys: [key.jwk] };
    const token = signToken({
      kid: "kid-1",
      payload: validPayload({ email_verified: false }),
      privateKey: key.privateKey,
    });

    await assert.rejects(() => verifyIdToken(token), /not verified/);
  });

  test("rejects alg: none outright, without ever trusting the (missing) signature", async () => {
    const token = signToken({
      kid: "kid-1",
      payload: validPayload(),
      alg: "none",
      omitSignature: true,
    });

    await assert.rejects(() => verifyIdToken(token), /unsupported algorithm/);
  });

  test("rejects a kid with no matching JWKS key", async () => {
    const key = makeKeyPair("kid-1");
    servedJwks = { keys: [] }; // kid-1 is not on offer
    const token = signToken({ kid: "kid-1", payload: validPayload(), privateKey: key.privateKey });

    await assert.rejects(() => verifyIdToken(token), /no google signing key found/i);
  });

  test("rejects a malformed token", async () => {
    await assert.rejects(() => verifyIdToken("not-a-jwt"), /malformed/);
  });
});

describe("OAuth CSRF state", () => {
  test("a freshly minted state verifies against its own signed cookie", () => {
    const { state, cookie } = newOauthState();
    assert.equal(verifyOauthState(cookieValue(cookie, "rt_oauth_state"), state), true);
  });

  test("a mismatched state is rejected", () => {
    const { cookie } = newOauthState();
    assert.equal(verifyOauthState(cookieValue(cookie, "rt_oauth_state"), "some-other-state"), false);
  });

  test("a tampered cookie signature is rejected", () => {
    const { state, cookie } = newOauthState();
    const value = cookieValue(cookie, "rt_oauth_state");
    const tampered = value.slice(0, -1) + (value.endsWith("0") ? "1" : "0");
    assert.equal(verifyOauthState(tampered, state), false);
  });

  test("a missing cookie is rejected", () => {
    assert.equal(verifyOauthState(undefined, "some-state"), false);
  });

  test("a missing supplied state is rejected", () => {
    const { cookie } = newOauthState();
    assert.equal(verifyOauthState(cookieValue(cookie, "rt_oauth_state"), undefined), false);
  });
});

describe("googleConfigured / authorizeUrl", () => {
  const originalClientId = process.env["GOOGLE_CLIENT_ID"];
  const originalClientSecret = process.env["GOOGLE_CLIENT_SECRET"];

  afterEach(() => {
    if (originalClientId === undefined) delete process.env["GOOGLE_CLIENT_ID"];
    else process.env["GOOGLE_CLIENT_ID"] = originalClientId;
    if (originalClientSecret === undefined) delete process.env["GOOGLE_CLIENT_SECRET"];
    else process.env["GOOGLE_CLIENT_SECRET"] = originalClientSecret;
  });

  test("googleConfigured is false unless both env vars are set", () => {
    delete process.env["GOOGLE_CLIENT_ID"];
    delete process.env["GOOGLE_CLIENT_SECRET"];
    assert.equal(googleConfigured(), false);

    process.env["GOOGLE_CLIENT_ID"] = "id";
    assert.equal(googleConfigured(), false);

    process.env["GOOGLE_CLIENT_SECRET"] = "secret";
    assert.equal(googleConfigured(), true);
  });

  test("authorizeUrl carries the required parameters", () => {
    process.env["GOOGLE_CLIENT_ID"] = CLIENT_ID;
    const url = new URL(authorizeUrl("https://treasury.example.com/auth/google/callback", "abc123"));
    assert.equal(url.origin + url.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
    assert.equal(url.searchParams.get("client_id"), CLIENT_ID);
    assert.equal(url.searchParams.get("redirect_uri"), "https://treasury.example.com/auth/google/callback");
    assert.equal(url.searchParams.get("response_type"), "code");
    assert.equal(url.searchParams.get("scope"), "openid email profile");
    assert.equal(url.searchParams.get("access_type"), "online");
    assert.equal(url.searchParams.get("prompt"), "select_account");
    assert.equal(url.searchParams.get("state"), "abc123");
  });
});

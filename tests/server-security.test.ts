import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import {
  hasAccess,
  hasCsrfCookie,
  sessionCookie,
  signSession,
  resolveSessionIdentity,
  validRequestOrigin,
  validCsrfToken,
  verifySession,
  type SessionIdentity,
} from "../src/web/server.ts";
import { openMemoryDb } from "../src/db/index.ts";
import { setUserActive, setUserRole, upsertUser } from "../src/domain/users.ts";

const treasurer: SessionIdentity = {
  role: "treasurer",
  userId: 7,
  email: "treasurer@example.org",
  name: "Treasurer",
  authMethod: "google",
};

const originalNodeEnv = process.env["NODE_ENV"];
const originalPublicUrl = process.env["RAISE_PUBLIC_URL"];

afterEach(() => {
  if (originalNodeEnv === undefined) delete process.env["NODE_ENV"];
  else process.env["NODE_ENV"] = originalNodeEnv;
  if (originalPublicUrl === undefined) delete process.env["RAISE_PUBLIC_URL"];
  else process.env["RAISE_PUBLIC_URL"] = originalPublicUrl;
});

describe("signed sessions and exact roles", () => {
  it("round-trips the trusted identity", () => {
    const verified = verifySession(signSession(treasurer));
    assert.deepEqual(verified === undefined ? undefined : { ...verified, authenticatedAt: undefined }, { ...treasurer, authenticatedAt: undefined });
    assert.equal(typeof verified?.authenticatedAt, "number");
  });

  it("rejects a tampered payload", () => {
    const token = signSession(treasurer);
    const [payload, signature] = token.split(".");
    assert.equal(verifySession(`${payload}x.${signature}`), undefined);
  });

  it("gives a Director full operational access but keeps Director approval distinct", () => {
    const director = { ...treasurer, role: "director" as const };
    assert.equal(hasAccess("authenticated", director), true);
    assert.equal(hasAccess("director", director), true);
    assert.equal(hasAccess("treasurer", director), true);
    assert.equal(hasAccess("director", treasurer), false);
  });

  it("recognises President as a national officer without granting legacy Director access", () => {
    const president = { ...treasurer, role: "president" as const };
    assert.equal(hasAccess("authenticated", president), true);
    assert.equal(hasAccess("president", president), true);
    assert.equal(hasAccess("director", president), false);
  });

  it("keeps chapter leaders out of every national-team access level", () => {
    const chapterLeader = { ...treasurer, role: "chapter_leader" as const };
    assert.equal(hasAccess("chapter_member", chapterLeader), true);
    assert.equal(hasAccess("authenticated", chapterLeader), false);
    assert.equal(hasAccess("treasurer", chapterLeader), false);
    assert.equal(hasAccess("director", chapterLeader), false);
  });

  it("re-checks Google sessions against live role and active state", () => {
    const db = openMemoryDb();
    const id = upsertUser(db, { email: treasurer.email, name: treasurer.name, role: "treasurer" });
    const identity = { ...treasurer, userId: id };
    assert.equal(resolveSessionIdentity(db, identity)?.role, "treasurer");

    upsertUser(db, { email: "second@example.org", role: "treasurer" });
    setUserRole(db, id, "director");
    assert.equal(resolveSessionIdentity(db, identity)?.role, "director");

    setUserActive(db, id, false);
    assert.equal(resolveSessionIdentity(db, identity), undefined);
  });

  it("rejects a Google session whose signed email no longer matches its user id", () => {
    const db = openMemoryDb();
    const id = upsertUser(db, { email: "other@example.org", role: "treasurer" });
    assert.equal(resolveSessionIdentity(db, { ...treasurer, userId: id }), undefined);
  });

  it("sets Secure on production session cookies", () => {
    process.env["NODE_ENV"] = "production";
    assert.match(sessionCookie("token"), /; Secure$/);
  });
});

describe("synchroniser CSRF tokens", () => {
  const fresh = "9D8fp3kkzoPff7oT5gWgPpNn_4uJWDQmXThv3dF8-Rk";

  it("accepts the exact fresh token without depending on Origin", () => {
    assert.equal(validCsrfToken(fresh, fresh), true);
  });

  it("rejects missing, malformed, mismatched and stale tokens", () => {
    assert.equal(validCsrfToken("", ""), false);
    assert.equal(validCsrfToken("too-short", "too-short"), false);
    assert.equal(validCsrfToken(fresh, `${fresh}x`), false);
    assert.equal(validCsrfToken(fresh, "obsolete-token-from-an-older-form-000"), false);
  });

  it("recognises only a well-formed host cookie for privacy-browser fallback", () => {
    const request = (cookie: string): IncomingMessage => ({ headers: { cookie } }) as unknown as IncomingMessage;
    assert.equal(hasCsrfCookie(request(`rt_csrf=${fresh}`)), true);
    assert.equal(hasCsrfCookie(request("rt_csrf=too-short")), false);
    assert.equal(hasCsrfCookie(request("")), false);
  });
});

describe("POST origin validation", () => {
  function request(headers: Record<string, string>): IncomingMessage {
    return { headers } as unknown as IncomingMessage;
  }

  it("accepts the configured production origin", () => {
    process.env["NODE_ENV"] = "production";
    process.env["RAISE_PUBLIC_URL"] = "https://treasury.example.org";
    assert.equal(validRequestOrigin(request({ origin: "https://treasury.example.org" })), true);
  });

  it("rejects another origin even if it supplies the Host header", () => {
    process.env["NODE_ENV"] = "production";
    process.env["RAISE_PUBLIC_URL"] = "https://treasury.example.org";
    assert.equal(validRequestOrigin(request({ host: "evil.example", origin: "https://evil.example" })), false);
  });

  it("allows a missing Origin/Referer so the synchroniser token can validate WebKit forms", () => {
    process.env["NODE_ENV"] = "production";
    process.env["RAISE_PUBLIC_URL"] = "https://treasury.example.org";
    assert.equal(validRequestOrigin(request({ host: "treasury.example.org" })), true);
  });
});

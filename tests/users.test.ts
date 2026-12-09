import { describe, test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { openMemoryDb, type Db } from "../src/db/index.ts";
import {
  allowedSignInRole,
  countActiveTreasurers,
  countActiveUsers,
  getUserByEmail,
  getUserById,
  listUsers,
  normaliseEmail,
  recordLogin,
  setUserActive,
  setUserRole,
  upsertUser,
} from "../src/domain/users.ts";

describe("normaliseEmail", () => {
  test("trims and lower-cases", () => {
    assert.equal(normaliseEmail("  Sam.Patel@Example.COM  "), "sam.patel@example.com");
  });
});

describe("upsertUser / getUserByEmail / getUserById / listUsers", () => {
  let db: Db;
  beforeEach(() => {
    db = openMemoryDb();
  });

  test("creates a new user with the email normalised", () => {
    const id = upsertUser(db, { email: "  Bill@Example.com ", role: "treasurer", name: "Bill" });
    const user = getUserById(db, id);
    assert.equal(user?.email, "bill@example.com");
    assert.equal(user?.name, "Bill");
    assert.equal(user?.role, "treasurer");
    assert.equal(user?.active, true);
    assert.equal(user?.googleSub, undefined);
    assert.equal(user?.lastLoginAt, undefined);
  });

  test("getUserByEmail is case-insensitive", () => {
    upsertUser(db, { email: "bill@example.com", role: "treasurer" });
    assert.equal(getUserByEmail(db, "BILL@EXAMPLE.COM")?.email, "bill@example.com");
    assert.equal(getUserByEmail(db, "  Bill@Example.com  ")?.email, "bill@example.com");
  });

  test("upserting the same email again edits rather than duplicates", () => {
    const id1 = upsertUser(db, { email: "sam@example.com", role: "viewer", name: "Sam" });
    const id2 = upsertUser(db, { email: "SAM@example.com", role: "director", name: "Sam Patel" });
    assert.equal(id1, id2);

    const users = listUsers(db);
    assert.equal(users.length, 1);
    assert.equal(users[0]?.role, "director");
    assert.equal(users[0]?.name, "Sam Patel");
  });

  test("upsertUser refuses an empty email", () => {
    assert.throws(() => upsertUser(db, { email: "   ", role: "viewer" }), /needs an email/);
  });

  test("listUsers orders by email", () => {
    upsertUser(db, { email: "zoe@example.com", role: "viewer" });
    upsertUser(db, { email: "amy@example.com", role: "viewer" });
    const emails = listUsers(db).map((user) => user.email);
    assert.deepEqual(emails, ["amy@example.com", "zoe@example.com"]);
  });

  test("getUserById / getUserByEmail return undefined for an unknown user", () => {
    assert.equal(getUserById(db, 999), undefined);
    assert.equal(getUserByEmail(db, "nobody@example.com"), undefined);
  });
});

describe("countActiveUsers / countActiveTreasurers", () => {
  let db: Db;
  beforeEach(() => {
    db = openMemoryDb();
  });

  test("counts only active users, and only treasurers for the treasurer count", () => {
    const treasurer = upsertUser(db, { email: "t@example.com", role: "treasurer" });
    upsertUser(db, { email: "d@example.com", role: "director" });
    const inactiveTreasurer = upsertUser(db, { email: "old@example.com", role: "treasurer" });
    setUserActive(db, inactiveTreasurer, false);

    assert.equal(countActiveUsers(db), 2);
    assert.equal(countActiveTreasurers(db), 1);
    assert.equal(countActiveTreasurers(db, treasurer), 0);
  });
});

describe("recordLogin", () => {
  let db: Db;
  beforeEach(() => {
    db = openMemoryDb();
  });

  test("stamps last_login_at and binds google_sub on first login", () => {
    const id = upsertUser(db, { email: "bill@example.com", role: "treasurer" });
    assert.equal(getUserById(db, id)?.lastLoginAt, undefined);

    recordLogin(db, id, "google-sub-123");
    const user = getUserById(db, id);
    assert.notEqual(user?.lastLoginAt, undefined);
    assert.equal(user?.googleSub, "google-sub-123");
  });

  test("does not re-point an existing google_sub binding to a different account", () => {
    const id = upsertUser(db, { email: "bill@example.com", role: "treasurer" });
    assert.equal(recordLogin(db, id, "original-sub"), true);
    assert.equal(recordLogin(db, id, "different-sub"), false);
    assert.equal(getUserById(db, id)?.googleSub, "original-sub");
  });

  test("refuses to stamp an unknown user", () => {
    assert.equal(recordLogin(db, 999_999, "google-sub"), false);
  });

  test("without a googleSub, just stamps the login time", () => {
    const id = upsertUser(db, { email: "bill@example.com", role: "treasurer" });
    recordLogin(db, id);
    assert.equal(getUserById(db, id)?.googleSub, undefined);
    assert.notEqual(getUserById(db, id)?.lastLoginAt, undefined);
  });
});

describe("allowedSignInRole — the allowlist policy", () => {
  test("an unknown email (undefined user) is refused", () => {
    assert.equal(allowedSignInRole(undefined), undefined);
  });

  test("an inactive treasurer (deactivated while another treasurer exists) is refused sign-in", () => {
    const db = openMemoryDb();
    const id = upsertUser(db, { email: "bill@example.com", role: "treasurer" });
    upsertUser(db, { email: "other@example.com", role: "treasurer" });
    setUserActive(db, id, false);
    assert.equal(allowedSignInRole(getUserById(db, id)), undefined);
  });

  test("a viewer cannot sign in to treasurer pages", () => {
    const db = openMemoryDb();
    const id = upsertUser(db, { email: "viewer@example.com", role: "viewer" });
    assert.equal(allowedSignInRole(getUserById(db, id)), undefined);
  });

  test("an active treasurer or director is allowed, with their role returned", () => {
    const db = openMemoryDb();
    const treasurerId = upsertUser(db, { email: "t@example.com", role: "treasurer" });
    const directorId = upsertUser(db, { email: "d@example.com", role: "director" });
    assert.equal(allowedSignInRole(getUserById(db, treasurerId)), "treasurer");
    assert.equal(allowedSignInRole(getUserById(db, directorId)), "director");
  });

  /**
   * Authorisation here is per-address, never per-domain. Volunteers arrive on
   * personal and university addresses, so a domain allowlist would lock
   * out most of the team. Google restricting sign-in to one Workspace domain is
   * an OAuth consent-screen setting, not something this code should mirror.
   */
  test("membership of the allowlist is per-address, at any email domain", () => {
    const db = openMemoryDb();
    for (const email of ["sam.patel@example.com", "member@example.net", "someone@example.ac.uk", "treasurer@raise.example.org"]) {
      const id = upsertUser(db, { email, role: "treasurer" });
      assert.equal(allowedSignInRole(getUserById(db, id)), "treasurer", `${email} must be able to hold a staff role`);
    }
    assert.equal(
      allowedSignInRole(getUserByEmail(db, "stranger@raise.example.org")),
      undefined,
      "sharing a domain with an allowlisted user grants nothing",
    );
  });
});

describe("last-active-treasurer protection", () => {
  let db: Db;
  beforeEach(() => {
    db = openMemoryDb();
  });

  test("setUserActive refuses to deactivate the sole active treasurer", () => {
    const id = upsertUser(db, { email: "bill@example.com", role: "treasurer" });
    assert.throws(() => setUserActive(db, id, false), /only active treasurer/);
    assert.equal(getUserById(db, id)?.active, true);
  });

  test("setUserActive allows deactivating a treasurer when another active treasurer remains", () => {
    const id = upsertUser(db, { email: "bill@example.com", role: "treasurer" });
    upsertUser(db, { email: "alex.morgan@example.com", role: "treasurer" });
    setUserActive(db, id, false);
    assert.equal(getUserById(db, id)?.active, false);
  });

  test("setUserRole refuses to demote the sole active treasurer", () => {
    const id = upsertUser(db, { email: "bill@example.com", role: "treasurer" });
    assert.throws(() => setUserRole(db, id, "viewer"), /only active treasurer/);
    assert.equal(getUserById(db, id)?.role, "treasurer");
  });

  test("setUserRole allows demoting a treasurer when another active treasurer remains", () => {
    const id = upsertUser(db, { email: "bill@example.com", role: "treasurer" });
    upsertUser(db, { email: "alex.morgan@example.com", role: "treasurer" });
    setUserRole(db, id, "director");
    assert.equal(getUserById(db, id)?.role, "director");
  });

  test("upsertUser refuses to demote the sole active treasurer via an edit", () => {
    upsertUser(db, { email: "bill@example.com", role: "treasurer" });
    assert.throws(() => upsertUser(db, { email: "bill@example.com", role: "viewer" }), /only active treasurer/);
  });

  test("deactivating a non-treasurer never triggers the lockout guard", () => {
    const id = upsertUser(db, { email: "viewer@example.com", role: "viewer" });
    setUserActive(db, id, false);
    assert.equal(getUserById(db, id)?.active, false);
  });

  test("a role/active change that does not remove the last active treasurer status is a no-op guard-wise", () => {
    const id = upsertUser(db, { email: "bill@example.com", role: "treasurer" });
    // Re-affirming treasurer + active should never throw.
    setUserRole(db, id, "treasurer");
    setUserActive(db, id, true);
    assert.equal(getUserById(db, id)?.role, "treasurer");
    assert.equal(getUserById(db, id)?.active, true);
  });
});

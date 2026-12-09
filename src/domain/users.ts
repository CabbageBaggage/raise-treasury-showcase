import type { Db } from "../db/index.ts";
import { nowIso } from "../db/index.ts";

/**
 * The sign-in allowlist over the `users` table (schema in
 * migrations/002-oauth-receipts-training-budget.sql).
 *
 * Google OAuth (../web/oauth.ts) establishes *identity* — that a request
 * really comes from a given Google account. This module decides
 * *authorisation* — whether that account is allowed into the books, and as
 * what. The two are deliberately separate: nobody is ever auto-created from
 * a successful Google sign-in (see allowedSignInRole and the bootstrap path
 * in web/pages/auth.ts).
 */

export type UserRole = "treasurer" | "president" | "director" | "viewer";

/** The subset of roles that may actually sign in to the treasurer pages. */
export type SignInRole = "treasurer" | "president" | "director";

export type User = {
  readonly id: number;
  readonly email: string;
  readonly name: string;
  readonly role: UserRole;
  readonly googleSub: string | undefined;
  readonly active: boolean;
  readonly notes: string;
  readonly createdAt: string;
  readonly lastLoginAt: string | undefined;
};

export type UpsertUserInput = {
  readonly email: string;
  readonly role: UserRole;
  readonly name?: string;
  readonly notes?: string;
};

// ------------------------------------------------------------------- rows

type RawUserRow = {
  id: number;
  email: string;
  name: string;
  role: UserRole;
  googleSub: string | null;
  active: number;
  notes: string;
  createdAt: string;
  lastLoginAt: string | null;
};

const USER_COLUMNS = `
  id, email, name, role, google_sub AS googleSub, active, notes,
  created_at AS createdAt, last_login_at AS lastLoginAt
`;

function mapUserRow(row: RawUserRow): User {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    googleSub: row.googleSub ?? undefined,
    active: row.active === 1,
    notes: row.notes,
    createdAt: row.createdAt,
    lastLoginAt: row.lastLoginAt ?? undefined,
  };
}

/** Emails normalise to lower-case, trimmed — the only form ever stored or compared. */
export function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}

// ---------------------------------------------------------------- read API

export function listUsers(db: Db): User[] {
  const rows = db.prepare(`SELECT ${USER_COLUMNS} FROM users ORDER BY email`).all() as unknown as RawUserRow[];
  return rows.map(mapUserRow);
}

export function getUserById(db: Db, id: number): User | undefined {
  const row = db.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`).get(id) as unknown as RawUserRow | undefined;
  return row === undefined ? undefined : mapUserRow(row);
}

/** Case-insensitive lookup — the only kind, since emails are normalised at write time. */
export function getUserByEmail(db: Db, email: string): User | undefined {
  const normalised = normaliseEmail(email);
  const row = db.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE LOWER(email) = ?`).get(normalised) as unknown as
    | RawUserRow
    | undefined;
  return row === undefined ? undefined : mapUserRow(row);
}

export function countActiveUsers(db: Db): number {
  const row = db.prepare(`SELECT COUNT(*) AS count FROM users WHERE active = 1`).get() as { count: number };
  return row.count;
}

/** Active treasurers, optionally excluding one user id (used when checking "is this the last one"). */
export function countActiveTreasurers(db: Db, excludingId?: number): number {
  const row =
    excludingId === undefined
      ? (db.prepare(`SELECT COUNT(*) AS count FROM users WHERE active = 1 AND role = 'treasurer'`).get() as {
          count: number;
        })
      : (db
          .prepare(`SELECT COUNT(*) AS count FROM users WHERE active = 1 AND role = 'treasurer' AND id != ?`)
          .get(excludingId) as { count: number });
  return row.count;
}

/**
 * The sign-in policy in one place: an account may sign in only if it is on
 * the allowlist, active, and has a role that is actually allowed into the
 * treasurer pages. Returns undefined for an unknown email, an inactive user,
 * or a viewer — the caller (web/pages/auth.ts) must not distinguish these
 * cases to the visitor, so it deliberately gets back nothing more than
 * "no" either way.
 */
export function allowedSignInRole(user: User | undefined): SignInRole | undefined {
  if (user === undefined) return undefined;
  if (!user.active) return undefined;
  if (user.role !== "treasurer" && user.role !== "president" && user.role !== "director") return undefined;
  return user.role;
}

// --------------------------------------------------------------- write API

/**
 * Refuses a role/active change that would leave zero active treasurers —
 * explaining rather than silently allowing a lockout. `becomingRole` and
 * `becomingActive` describe the state the user is about to move to.
 */
function assertNotRemovingLastActiveTreasurer(
  db: Db,
  user: User,
  becomingRole: UserRole,
  becomingActive: boolean,
): void {
  const wasActiveTreasurer = user.role === "treasurer" && user.active;
  const staysActiveTreasurer = becomingRole === "treasurer" && becomingActive;
  if (!wasActiveTreasurer || staysActiveTreasurer) return;

  if (countActiveTreasurers(db, user.id) === 0) {
    throw new Error(
      `Cannot change ${user.email}: they are the only active treasurer. Promote or activate another ` +
        `treasurer first, so the books are never left with nobody able to sign in as treasurer.`,
    );
  }
}

/**
 * Adds a new email to the allowlist, or edits an existing user's name/role/
 * notes. Never touches `active` or `google_sub` on an existing row — those
 * change only via setUserActive and a successful Google sign-in
 * respectively. Guarded by the same last-active-treasurer rule as
 * setUserRole, since editing an existing user here can change their role.
 */
export function upsertUser(db: Db, input: UpsertUserInput): number {
  const email = normaliseEmail(input.email);
  if (email === "") throw new Error("A user needs an email address.");

  const existing = getUserByEmail(db, email);
  if (existing === undefined) {
    const result = db
      .prepare(`INSERT INTO users (email, name, role, active, notes, created_at) VALUES (?, ?, ?, 1, ?, ?)`)
      .run(email, input.name ?? "", input.role, input.notes ?? "", nowIso());
    return Number(result.lastInsertRowid);
  }

  assertNotRemovingLastActiveTreasurer(db, existing, input.role, existing.active);

  db.prepare(`UPDATE users SET name = ?, role = ?, notes = ? WHERE id = ?`).run(
    input.name ?? existing.name,
    input.role,
    input.notes ?? existing.notes,
    existing.id,
  );
  return existing.id;
}

export function setUserRole(db: Db, id: number, role: UserRole): void {
  const user = getUserById(db, id);
  if (user === undefined) throw new Error(`No such user ${id}.`);

  assertNotRemovingLastActiveTreasurer(db, user, role, user.active);

  db.prepare(`UPDATE users SET role = ? WHERE id = ?`).run(role, id);
}

export function setUserActive(db: Db, id: number, active: boolean): void {
  const user = getUserById(db, id);
  if (user === undefined) throw new Error(`No such user ${id}.`);

  assertNotRemovingLastActiveTreasurer(db, user, user.role, active);

  db.prepare(`UPDATE users SET active = ? WHERE id = ?`).run(active ? 1 : 0, id);
}

/**
 * Records a successful sign-in. When `googleSub` is supplied and the user
 * has no `google_sub` on file yet, this binds the Google account to the row
 * (COALESCE keeps whatever was already there — a login never re-points an
 * existing binding to a different Google account).
 */
export function recordLogin(db: Db, id: number, googleSub?: string): boolean {
  const user = getUserById(db, id);
  if (user === undefined) return false;

  if (googleSub === undefined || googleSub === "") {
    db.prepare(`UPDATE users SET last_login_at = ? WHERE id = ?`).run(nowIso(), id);
    return true;
  }

  // The email address is not enough once a Google account has been bound:
  // a re-created or different Google identity with the same email must not
  // silently inherit the old account's treasury access.
  if (user.googleSub !== undefined && user.googleSub !== googleSub) return false;

  db.prepare(`UPDATE users SET last_login_at = ?, google_sub = COALESCE(google_sub, ?) WHERE id = ?`).run(
    nowIso(),
    googleSub,
    id,
  );
  return true;
}

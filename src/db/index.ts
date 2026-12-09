import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

export type Db = DatabaseSync;

export const DEFAULT_DB_PATH = "treasury.db";
export const CURRENT_SCHEMA_VERSION = 11;

/**
 * Open (creating if needed) the treasury database and bring it to the current
 * schema version. There is exactly one database file; backing it up is `cp`.
 */
export function openDb(path: string = DEFAULT_DB_PATH): Db {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA synchronous = FULL");
  const version = userVersion(db);
  if (version > CURRENT_SCHEMA_VERSION) {
    db.close();
    throw new Error(
      `Database schema ${version} is newer than this application supports (${CURRENT_SCHEMA_VERSION}). ` +
        `Refusing to start an older binary against newer books.`,
    );
  }
  migrate(db);
  return db;
}

/** An in-memory database, used by the tests. */
export function openMemoryDb(): Db {
  return openDb(":memory:");
}

const MIGRATIONS: readonly { version: number; file: string }[] = [
  { version: 1, file: "schema.sql" },
  { version: 2, file: "migrations/002-oauth-receipts-training-budget.sql" },
  { version: 3, file: "migrations/003-bank-posting-and-resolutions.sql" },
  { version: 4, file: "migrations/004-receipt-extraction-audit.sql" },
  { version: 5, file: "migrations/005-operations-and-extraction-effort.sql" },
  { version: 6, file: "migrations/006-final-launch-decisions.sql" },
  { version: 7, file: "migrations/007-product-ux-redesign.sql" },
  { version: 8, file: "migrations/008-request-budget-attribution.sql" },
  { version: 9, file: "migrations/009-budget-history-and-finance-resolutions.sql" },
  { version: 10, file: "migrations/010-ledger-review-workflow.sql" },
  { version: 11, file: "migrations/011-production-readiness.sql" },
];

function migrate(db: Db): void {
  for (const migration of MIGRATIONS) {
    if (userVersion(db) >= migration.version) continue;
    db.exec(readFileSync(join(here, migration.file), "utf8"));
  }
}

function userVersion(db: Db): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  return row?.user_version ?? 0;
}

let savepointDepth = 0;

/**
 * Run `work` inside a transaction, rolling back if it throws.
 *
 * Nest-safe: a nested call uses a SAVEPOINT rather than a second BEGIN, which
 * SQLite would reject. That matters because the request workflow composes —
 * marking a request paid writes the status, the event and the notification,
 * and a caller may already have a transaction open around all of it. Without
 * nesting support the inner call would throw and the outer work would be lost.
 */
export function transact<T>(db: Db, work: () => T): T {
  if (db.isTransaction) {
    const name = `sp_${savepointDepth++}`;
    db.exec(`SAVEPOINT ${name}`);
    try {
      const result = work();
      db.exec(`RELEASE ${name}`);
      return result;
    } catch (error) {
      db.exec(`ROLLBACK TO ${name}`);
      db.exec(`RELEASE ${name}`);
      throw error;
    } finally {
      savepointDepth -= 1;
    }
  }

  db.exec("BEGIN");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}

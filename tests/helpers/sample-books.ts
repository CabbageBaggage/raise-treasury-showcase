import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { openDb, openMemoryDb, type Db } from "../../src/db/index.ts";
import { reconstruct } from "../../src/reconstruction/run.ts";

/**
 * Synthetic books for the tests. Everything here is built from the made-up
 * sample files in examples/, so the suite runs end to end on a fresh clone.
 */

export const SAMPLE_BANK_CSV = fileURLToPath(new URL("../../examples/sample-coop-bank.csv", import.meta.url));
export const SAMPLE_STRIPE_CSV = fileURLToPath(new URL("../../examples/sample-stripe-payments.csv", import.meta.url));

/** A clean reconstruction of the sample books, in memory. */
export function reconstructedSampleDb(): Db {
  const db = openMemoryDb();
  reconstruct(db, SAMPLE_BANK_CSV);
  return db;
}

/** A clean reconstruction of the sample books, written to a database file. */
export function writeReconstructedSampleDb(path: string): void {
  const db = openDb(path);
  try {
    reconstruct(db, SAMPLE_BANK_CSV);
  } finally {
    db.close();
  }
}

const THROUGH_VERSION_EIGHT = [
  "schema.sql",
  "migrations/002-oauth-receipts-training-budget.sql",
  "migrations/003-bank-posting-and-resolutions.sql",
  "migrations/004-receipt-extraction-audit.sql",
  "migrations/005-operations-and-extraction-effort.sql",
  "migrations/006-final-launch-decisions.sql",
  "migrations/007-product-ux-redesign.sql",
  "migrations/008-request-budget-attribution.sql",
] as const;

/** Tables copied from the clean reconstruction, in foreign-key order. */
const COPIED_TABLES = [
  "chapters",
  "fundraisers",
  "settings",
  "open_items",
  "imports",
  "bank_transactions",
  "budgets",
  "budget_lines",
  "ledger_entries",
] as const;

/**
 * Groups that schemas 9 and 11 add to an existing database. A database
 * created before schema 9 gets them from those migrations, not from the
 * reconstruction seeds, so the simulated older copy starts without them.
 */
const GROUPS_ADDED_BY_MIGRATIONS = [
  "TRF-2026-08-14-DURHAM-REDESIGNATION",
  "TRF-2026-08-19-ALUMNI-RETURN",
  "TRF-2026-05-19-CAMBRIDGE-MATCH",
] as const;

/**
 * Simulate sample books created at schema 8 and upgraded in place. The fixture
 * has the same bank rows and opening position as a clean reconstruction, plus
 * an illustrative older representation that migrations 009 to 011 are written
 * to correct: a Cambridge £3,500-out/£500-back pair, a release of the
 * designated gift into unrestricted funds, and open review flags on the rows
 * those migrations resolve. Opening it with `openDb` runs the upgrade path. The
 * result must agree with a clean reconstruction; that is what
 * tests/historical-balances.test.ts asserts.
 */
export function writeMigratedSampleDb(path: string): void {
  const clean = reconstructedSampleDb();
  const legacy = new DatabaseSync(path);
  try {
    for (const file of THROUGH_VERSION_EIGHT) {
      legacy.exec(readFileSync(fileURLToPath(new URL(`../../src/db/${file}`, import.meta.url)), "utf8"));
    }
    legacy.exec("PRAGMA foreign_keys = OFF");
    legacy.exec("BEGIN");
    for (const table of COPIED_TABLES) copyTable(clean, legacy, table);

    const groups = GROUPS_ADDED_BY_MIGRATIONS.map((group) => `'${group}'`).join(", ");
    legacy.exec(`DELETE FROM ledger_entries WHERE transfer_group IN (${groups})`);

    const insert = legacy.prepare(
      `INSERT INTO ledger_entries
         (entry_date, kind, chapter_id, fund, designated_to, amount_pence, category, description,
          bank_transaction_id, transfer_group, source, needs_review, review_note, created_at)
       VALUES (?, 'internal', ?, ?, ?, ?, ?, ?, NULL, ?, 'legacy-ledger-transfers', ?, ?, '2026-08-10T00:00:00.000Z')`,
    );
    const legacyTransfers: [string, string, string, string | null, number, string, string, string, number, string][] = [
      ["2026-05-12", "cambridge", "chapter_restricted", null, -350_000, "reclassification", "Cambridge reserves moved to pending donation", "TRF-2026-05-12-CAMBRIDGE-RESERVES", 0, ""],
      ["2026-05-12", "national", "amf_pass_through", null, 350_000, "match_funding_income", "Cambridge reserves held for AMF matching", "TRF-2026-05-12-CAMBRIDGE-RESERVES", 0, ""],
      ["2026-05-19", "national", "amf_pass_through", null, -50_000, "reclassification", "Unused Cambridge reserve returned", "TRF-2026-05-19-CAMBRIDGE-RESIDUAL", 1, "Confirm the residual return."],
      ["2026-05-19", "cambridge", "chapter_restricted", null, 50_000, "reclassification", "Unused Cambridge reserve returned", "TRF-2026-05-19-CAMBRIDGE-RESIDUAL", 0, ""],
      ["2026-05-21", "national", "designated", "Example Partner Charity", -8_000, "reclassification", "Designated gift released", "TRF-2026-05-21-DESIGNATED-RELEASE", 0, ""],
      ["2026-05-21", "national", "unrestricted", null, 8_000, "reclassification", "Designated gift released", "TRF-2026-05-21-DESIGNATED-RELEASE", 1, "Decide what happens to the designated gift."],
    ];
    for (const row of legacyTransfers) insert.run(...row);

    // Simulated review flags for the migrations to resolve.
    legacy.exec(`UPDATE ledger_entries SET needs_review = 1, review_note = 'Grant or repayable?'
                  WHERE transfer_group = 'TRF-2025-09-30-CHAPTER-FUNDING' AND chapter_id = 'alumni'`);
    legacy.exec(`UPDATE ledger_entries SET needs_review = 1, review_note = 'Refund or redesignate.'
                  WHERE entry_date = '2026-03-16' AND chapter_id = 'durham' AND category = 'match_funding_income'`);
    legacy.exec("COMMIT");
  } finally {
    legacy.close();
    clean.close();
  }

  // Upgrade the simulated older books through migrations 009 to 011.
  openDb(path).close();
}

function copyTable(source: DatabaseSync, target: DatabaseSync, table: string): void {
  const columnsOf = (db: DatabaseSync) =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[]).map((column) => column.name);
  const targetColumns = new Set(columnsOf(target));
  const columns = columnsOf(source).filter((column) => targetColumns.has(column));
  const list = columns.join(", ");
  const insert = target.prepare(`INSERT INTO ${table} (${list}) VALUES (${columns.map(() => "?").join(", ")})`);
  for (const row of source.prepare(`SELECT ${list} FROM ${table}`).all() as unknown as Record<string, unknown>[]) {
    insert.run(...columns.map((column) => row[column] as never));
  }
}

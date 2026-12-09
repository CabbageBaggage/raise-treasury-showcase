import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openDb } from "../src/db/index.ts";
import { DatabaseSync } from "node:sqlite";

test("schema 6 replaces the two provisional launch notes in an existing database", () => {
  const directory = mkdtempSync(join(tmpdir(), "raise-launch-migration-"));
  const path = join(directory, "treasury.db");

  try {
    let db = new DatabaseSync(path);
    for (const file of ["src/db/schema.sql","src/db/migrations/002-oauth-receipts-training-budget.sql","src/db/migrations/003-bank-posting-and-resolutions.sql","src/db/migrations/004-receipt-extraction-audit.sql","src/db/migrations/005-operations-and-extraction-effort.sql"]) db.exec(readFileSync(file,"utf8"));
    const insertSetting = db.prepare(
      "INSERT INTO settings (key, value, kind, label, help, updated_at) VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)",
    );
    insertSetting.run(
      "approval.director_threshold_pence", "20000", "pence", "Director co-approval threshold",
      "Set to £200 pending a decision.",
    );
    insertSetting.run(
      "opening.balance_pence", "1493304", "pence", "Reconstruction opening balance",
      "The £200 difference needs the August 2025 bank export to settle.",
    );
    db.prepare(
      "INSERT INTO chapters (id, name, aliases, status, is_national, notes) VALUES ('legacy', 'Legacy', '', 'active', 0, '')",
    ).run();
    db.prepare(
      "INSERT INTO chapters (id, name, aliases, status, is_national, notes) VALUES ('national', 'National', '', 'active', 1, '')",
    ).run();
    db.prepare(
      "INSERT INTO chapters (id, name, aliases, status, is_national, notes) VALUES ('durham', 'Durham', '', 'active', 0, '')",
    ).run();
    db.prepare(
      `INSERT INTO ledger_entries
        (entry_date, kind, chapter_id, fund, amount_pence, category, description, source, needs_review, review_note, created_at)
       VALUES ('2026-03-16', 'opening', 'durham', 'amf_pass_through', 6500, 'match_funding_income', 'Pending Durham receipt', 'test', 1, 'pending', CURRENT_TIMESTAMP)`,
    ).run();
    db.prepare(
      "INSERT INTO chapter_tokens (token, chapter_id, issued_at, expires_at, revoked) VALUES ('old-bearer-link', 'legacy', '2026-01-01', '2027-01-01', 0)",
    ).run();
    const oldBudgetId = Number(db.prepare(
      "INSERT INTO budgets (financial_year, status, approved_by, notes, created_at) VALUES ('2026/27', 'draft', '', '', CURRENT_TIMESTAMP)",
    ).run().lastInsertRowid);
    db.prepare(
      "INSERT INTO budget_lines (budget_id, chapter_id, category, kind, amount_pence, description) VALUES (?, NULL, 'admin', 'cost', 1000, 'Old unscoped line')",
    ).run(oldBudgetId);
    db.close();

    db = openDb(path);
    const version = db.prepare("PRAGMA user_version").get() as { user_version: number };
    const rows = db
      .prepare(
        "SELECT key, help FROM settings WHERE key IN ('approval.director_threshold_pence', 'opening.balance_pence')",
      )
      .all() as unknown as Array<{ key: string; help: string }>;
    const legacyToken = db.prepare("SELECT revoked FROM chapter_tokens WHERE token = 'old-bearer-link'").get() as {
      revoked: number;
    };
    const migratedBudgetLine = db.prepare("SELECT chapter_id AS chapterId FROM budget_lines WHERE budget_id = ?").get(
      oldBudgetId,
    ) as { chapterId: string };
    const durhamConsent = db.prepare(
      `SELECT COUNT(*) AS count, SUM(amount_pence) AS net
         FROM ledger_entries WHERE transfer_group = 'TRF-2026-08-14-DURHAM-REDESIGNATION'`,
    ).get() as { count: number; net: number };
    const originalDurham = db.prepare(
      `SELECT needs_review AS needsReview FROM ledger_entries
        WHERE entry_date = '2026-03-16' AND category = 'match_funding_income'`,
    ).get() as { needsReview: number };
    db.close();

    assert.equal(version.user_version, 11);
    const help = new Map(rows.map((row) => [row.key, row.help]));
    assert.match(help.get("approval.director_threshold_pence") ?? "", /one current Treasurer and one current President approval, recorded by two people/);
    assert.doesNotMatch(help.get("approval.director_threshold_pence") ?? "", /pending/i);
    assert.match(help.get("opening.balance_pence") ?? "", /no August transactions/);
    assert.match(help.get("opening.balance_pence") ?? "", /transcription error/);
    assert.doesNotMatch(help.get("opening.balance_pence") ?? "", /needs the August/i);
    assert.equal(legacyToken.revoked, 1, "the redesign migration must revoke every legacy chapter credential");
    assert.equal(migratedBudgetLine.chapterId, "national");
    assert.equal(durhamConsent.count, 2);
    assert.equal(durhamConsent.net, 0);
    assert.equal(originalDurham.needsReview, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

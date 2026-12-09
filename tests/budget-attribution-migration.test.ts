import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { openDb } from "../src/db/index.ts";
import { bootstrapHistoricalBudget, unassignedBudgetExpenditure } from "../src/domain/budget.ts";

const THROUGH_VERSION_NINE = [
  "src/db/schema.sql",
  "src/db/migrations/002-oauth-receipts-training-budget.sql",
  "src/db/migrations/003-bank-posting-and-resolutions.sql",
  "src/db/migrations/004-receipt-extraction-audit.sql",
  "src/db/migrations/005-operations-and-extraction-effort.sql",
  "src/db/migrations/006-final-launch-decisions.sql",
  "src/db/migrations/007-product-ux-redesign.sql",
  "src/db/migrations/008-request-budget-attribution.sql",
  "src/db/migrations/009-budget-history-and-finance-resolutions.sql",
] as const;

test("migration 010 assigns the 27 FY2025/26 operating costs and excludes six non-cost movements", () => {
  const directory = mkdtempSync(join(tmpdir(), "raise-budget-attribution-"));
  const path = join(directory, "treasury.db");

  try {
    let db = new DatabaseSync(path);
    db.exec("PRAGMA foreign_keys = ON");
    for (const file of THROUGH_VERSION_NINE) db.exec(readFileSync(file, "utf8"));
    db.prepare(
      `INSERT INTO chapters (id, name, aliases, status, is_national, notes)
       VALUES ('national', 'National', '', 'active', 1, ''),
              ('cambridge', 'Cambridge', '', 'active', 0, ''),
              ('durham', 'Durham', '', 'active', 0, '')`,
    ).run();
    const budgetId = Number(db.prepare(
      `INSERT INTO budgets (financial_year, status, approved_by, approved_on, notes, created_at)
       VALUES ('2025/26', 'closed', 'Treasurer', '2025-09-25', '', '2025-09-25')`,
    ).run().lastInsertRowid);
    const importId = Number(db.prepare(
      `INSERT INTO imports (kind, filename, sha256, imported_at, row_count, notes)
       VALUES ('coop-bank', 'historic.csv', 'historic-budget-attribution', '2026-08-14', 29, '')`,
    ).run().lastInsertRowid);
    const insertBank = db.prepare(
      `INSERT INTO bank_transactions
        (import_id, txn_date, payment_type, bank_reference, counterparty, amount_pence, dedupe_key, source_line)
       VALUES (?, '2026-02-01', 'Standing Order', ?, '', ?, ?, ?)`,
    );
    const insertLedger = db.prepare(
      `INSERT INTO ledger_entries
        (entry_date, kind, chapter_id, fund, designated_to, amount_pence, category, description,
         bank_transaction_id, transfer_group, source, needs_review, review_note, created_at, budget_line_id)
       VALUES ('2026-02-01', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'test', 0, '', '2026-08-14', NULL)`,
    );
    let sequence = 0;
    function addEntry(input: {
      readonly kind: "external" | "internal";
      readonly chapterId: string;
      readonly fund: string;
      readonly amountPence: number;
      readonly category: string;
      readonly description: string;
      readonly designatedTo?: string;
    }): void {
      sequence += 1;
      let bankId: number | null = null;
      let transferGroup: string | null = null;
      if (input.kind === "external") {
        bankId = Number(insertBank.run(
          importId,
          `REF-${sequence}`,
          input.amountPence,
          `budget-row-${sequence}`,
          sequence,
        ).lastInsertRowid);
      } else {
        transferGroup = `TRF-BUDGET-TEST-${sequence}`;
      }
      insertLedger.run(
        input.kind,
        input.chapterId,
        input.fund,
        input.designatedTo ?? null,
        input.amountPence,
        input.category,
        input.description,
        bankId,
        transferGroup,
      );
    }

    // The synthetic sample books' 18 Cambridge, 6 Durham and 3 National operating costs.
    for (const amountPence of [-4650, -5872, -890, -6840, -3310, -1460, -3975, -6840, -3845, -4430, -2485, -6320, -2950, -1325, -1325, -22500, -2750, -9200]) {
      addEntry({ kind: "external", chapterId: "cambridge", fund: "chapter_restricted", amountPence, category: "chapter_activity", description: "Cambridge reimbursement" });
    }
    for (const amountPence of [-2265, -2640, -13720, -5115, -2315, -1980]) {
      addEntry({ kind: "external", chapterId: "durham", fund: "chapter_restricted", amountPence, category: "chapter_activity", description: "Durham reimbursement" });
    }
    addEntry({ kind: "external", chapterId: "national", fund: "unrestricted", amountPence: -275, category: "bank_charges", description: "Bank commission" });
    addEntry({ kind: "external", chapterId: "national", fund: "unrestricted", amountPence: -3415, category: "other", description: "National cost" });
    addEntry({ kind: "external", chapterId: "national", fund: "unrestricted", amountPence: -2968, category: "other", description: "National cost" });

    addEntry({ kind: "internal", chapterId: "national", fund: "unrestricted", amountPence: -72000, category: "budget_allocation", description: "Chapter allocation" });
    addEntry({ kind: "internal", chapterId: "cambridge", fund: "chapter_restricted", amountPence: -350000, category: "reclassification", description: "Matching commitment" });
    addEntry({ kind: "external", chapterId: "national", fund: "amf_pass_through", amountPence: -857410, category: "amf_transfer", description: "AMF donations" });
    addEntry({ kind: "external", chapterId: "national", fund: "amf_pass_through", amountPence: -300000, category: "amf_transfer", description: "AMF matching" });
    addEntry({ kind: "internal", chapterId: "national", fund: "amf_pass_through", amountPence: -50000, category: "reclassification", description: "Residual return" });
    addEntry({ kind: "internal", chapterId: "national", fund: "designated", designatedTo: "Example Partner Charity", amountPence: -8000, category: "reclassification", description: "Liability release" });
    db.close();

    db = openDb(path);
    bootstrapHistoricalBudget(db);
    bootstrapHistoricalBudget(db);
    const zeroPlanLines = db.prepare(
      `SELECT chapter_id AS chapterId, category
         FROM budget_lines
        WHERE budget_id = ? AND kind = 'cost' AND amount_pence = 0
          AND description LIKE '%not budgeted in the original sample FY2025/26 proposal%'
        ORDER BY chapter_id, category`,
    ).all(budgetId) as unknown as Array<{ chapterId: string; category: string }>;
    assert.deepEqual(
      zeroPlanLines.map((line) => `${line.chapterId}:${line.category}`),
      ["cambridge:chapter_activity", "durham:chapter_activity", "national:bank_charges", "national:other"],
    );

    const attributed = db.prepare(
      `SELECT COUNT(*) AS count, SUM(le.amount_pence) AS total
         FROM ledger_entries le
         JOIN budget_lines bl ON bl.id = le.budget_line_id
        WHERE bl.budget_id = ?`,
    ).get(budgetId) as { count: number; total: number };
    assert.equal(attributed.count, 27);
    assert.equal(attributed.total, -125_660);
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM ledger_entries WHERE amount_pence < 0 AND budget_line_id IS NULL").get() as { count: number }).count,
      7,
    );
    assert.equal(unassignedBudgetExpenditure(db, "2025/26").length, 0);
    const decision = db.prepare(
      `SELECT amount_pence AS amountPence, detail FROM budget_events
        WHERE budget_id = ? AND kind = 'decision'
          AND detail LIKE 'Attributed 27 historical operating-cost postings%'`,
    ).get(budgetId) as { amountPence: number; detail: string };
    assert.equal(decision.amountPence, 125_660);
    assert.match(decision.detail, /Internal allocations, reclassifications and charity pass-through payments remain outside/);
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM budget_events WHERE detail LIKE 'Attributed % historical operating-cost postings%'").get() as { count: number }).count,
      1,
      "repeated application bootstrap must not duplicate the attribution audit event",
    );
    db.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

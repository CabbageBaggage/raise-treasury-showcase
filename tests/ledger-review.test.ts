import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openMemoryDb } from "../src/db/index.ts";
import { getLedgerReviewEntry, listLedgerReviewEvents, resolveLedgerReview } from "../src/domain/ledger-review.ts";

function setup(kind: "external" | "internal" = "external") {
  const db = openMemoryDb();
  db.prepare("INSERT INTO chapters (id,name,aliases,status,is_national,notes) VALUES ('national','National','','active',1,''),('durham','Durham','','active',0,'')").run();
  let bankId: number | null = null;
  let transferGroup: string | null = null;
  if (kind === "external") {
    const importId = Number(db.prepare("INSERT INTO imports (kind,filename,sha256,imported_at,row_count,notes) VALUES ('coop-bank','x','hash','2026-08-14',1,'')").run().lastInsertRowid);
    bankId = Number(db.prepare("INSERT INTO bank_transactions (import_id,txn_date,payment_type,bank_reference,counterparty,amount_pence,dedupe_key,source_line) VALUES (?,'2025-11-14','','','Sponsor',25000,'row',1)").run(importId).lastInsertRowid);
  } else {
    transferGroup = "TRF-TEST";
  }
  const id = Number(db.prepare(
    `INSERT INTO ledger_entries
      (entry_date,kind,chapter_id,fund,amount_pence,category,description,bank_transaction_id,transfer_group,source,needs_review,review_note,created_at)
     VALUES ('2025-11-14',?,'durham','chapter_restricted',25000,'other','Unclear receipt',?,?, 'test',1,'Confirm source','2026-08-14')`,
  ).run(kind, bankId, transferGroup).lastInsertRowid);
  return { db, id };
}

describe("ledger review decisions", () => {
  it("confirms the current treatment and preserves an append-only event", () => {
    const { db, id } = setup();
    const event = resolveLedgerReview(db, {
      ledgerEntryId: id, actor: "Treasurer", decisionNote: "Sponsor confirmed in writing.",
      chapterId: "durham", fund: "chapter_restricted", category: "other", description: "Unclear receipt",
    });
    assert.equal(event.action, "confirmed");
    assert.equal(getLedgerReviewEntry(db, id)?.needsReview, false);
    assert.equal(listLedgerReviewEvents(db, id)[0]?.decisionNote, "Sponsor confirmed in writing.");
    db.close();
  });

  it("allows a bank-backed entry to be reclassified without changing its amount or bank link", () => {
    const { db, id } = setup();
    const before = getLedgerReviewEntry(db, id)!;
    const event = resolveLedgerReview(db, {
      ledgerEntryId: id, actor: "Treasurer", decisionNote: "Original request confirms sponsorship.",
      chapterId: "durham", fund: "chapter_restricted", category: "sponsorship_income", description: "Durham sponsorship",
    });
    const after = getLedgerReviewEntry(db, id)!;
    assert.equal(event.action, "reclassified");
    assert.equal(after.amountPence, before.amountPence);
    assert.equal(after.bankTransactionId, before.bankTransactionId);
    assert.equal(after.category, "sponsorship_income");
    db.close();
  });

  it("refuses to edit one side of an internal transfer", () => {
    const { db, id } = setup("internal");
    assert.throws(() => resolveLedgerReview(db, {
      ledgerEntryId: id, actor: "Treasurer", decisionNote: "Move it elsewhere.",
      chapterId: "national", fund: "unrestricted", category: "reclassification", description: "Changed",
    }), /balanced corrective transfer/);
    assert.equal(getLedgerReviewEntry(db, id)?.needsReview, true);
    assert.equal(listLedgerReviewEvents(db, id).length, 0);
    db.close();
  });

  it("requires a decision note and cannot clear the same flag twice", () => {
    const { db, id } = setup();
    const input = { ledgerEntryId: id, actor: "Treasurer", decisionNote: "", chapterId: "durham", fund: "chapter_restricted", category: "other", description: "Unclear receipt" };
    assert.throws(() => resolveLedgerReview(db, input), /Explain the evidence/);
    resolveLedgerReview(db, { ...input, decisionNote: "Checked." });
    assert.throws(() => resolveLedgerReview(db, { ...input, decisionNote: "Again." }), /already been cleared/);
    assert.equal(listLedgerReviewEvents(db, id).length, 1);
    db.close();
  });
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { openMemoryDb } from "../src/db/index.ts";
import { importStripePaymentsCsv } from "../src/stripe/import.ts";
import { importPlatformDonationsCsv } from "../src/platform/import.ts";
import { resolveDriveReviewIfReconciled } from "../src/domain/drive-review.ts";
import { listLedgerReviewEvents } from "../src/domain/ledger-review.ts";

const STRIPE_FIXTURE = "tests/fixtures/stripe-payments-sample.csv";
const PLATFORM_HEADER = "id,createdAt,charity,donationCounted,fundraiserId,donationAmount,matchFundingAmount,contributionAmount,giftAidAmount";

test("a complete donor-free platform import passes all four controls and audibly clears the drive flag", () => {
  const db = openMemoryDb();
  db.exec(`
    INSERT INTO chapters (id,name,aliases,status,is_national,notes) VALUES
      ('national','National','','active',1,''),
      ('cambridge','Cambridge','','active',0,''),
      ('durham','Durham','','active',0,''),
      ('other','Other','','active',0,'');
    INSERT INTO fundraisers (id,chapter_id,year,internal_name) VALUES
      ('01HV7QK3M2N8P4R6T9W1XYZ0AB','cambridge',2026,'Cambridge'),
      ('01HV7QK5C8D2F4G6H9J1KMN3PQ','durham',2026,'Durham'),
      ('01UNKNOWNFUNDRAISERZZZZZZZ','other',2026,'Other');
  `);
  importStripePaymentsCsv(db, readFileSync(STRIPE_FIXTURE, "utf8"), STRIPE_FIXTURE);
  const bankImportId = Number(db.prepare(
    "INSERT INTO imports (kind,filename,sha256,imported_at,row_count,notes) VALUES ('coop-bank','bank.csv','drive-review-bank','2026-04-24',1,'')",
  ).run().lastInsertRowid);
  const bankId = Number(db.prepare(
    `INSERT INTO bank_transactions
      (import_id,txn_date,payment_type,bank_reference,counterparty,amount_pence,dedupe_key,source_line)
     VALUES (?,'2026-04-24','','JOINRAISE.ORG','Stripe Payments UK',12392,'drive-payout',1)`,
  ).run(bankImportId).lastInsertRowid);
  const ledgerInsert = db.prepare(
    `INSERT INTO ledger_entries
      (entry_date,kind,chapter_id,fund,amount_pence,category,description,bank_transaction_id,transfer_group,source,needs_review,review_state,review_note,created_at)
     VALUES ('2026-04-24',?,?,?,?,?,?,?,?,?,?,?,?,'2026-04-24')`,
  );
  const flaggedId = Number(ledgerInsert.run(
    "external", "national", "amf_pass_through", 11892, "donation_income", "Drive donations net of fees",
    bankId, null, "test", 1, "blocked", "Needs platform attribution",
  ).lastInsertRowid);
  ledgerInsert.run("external", "national", "unrestricted", 500, "contribution_income", "Contributions", bankId, null, "test", 0, "decision_needed", "");
  ledgerInsert.run("internal", "national", "amf_pass_through", 608, "payment_fees", "Fee top-up", null, "TRF-FEES", "test", 0, "decision_needed", "");
  ledgerInsert.run("internal", "national", "unrestricted", -608, "payment_fees", "Fee cost", null, "TRF-FEES", "test", 0, "decision_needed", "");

  const partial = [
    PLATFORM_HEADER,
    "p1,1775000000,AMF,true,01HV7QK3M2N8P4R6T9W1XYZ0AB,3000,1000,500,750",
  ].join("\n");
  importPlatformDonationsCsv(db, partial, "cambridge.csv");
  assert.equal(resolveDriveReviewIfReconciled(db, "Test Treasurer").resolved, false);

  const remaining = [
    PLATFORM_HEADER,
    "p2,1775000000,AMF,true,01HV7QK5C8D2F4G6H9J1KMN3PQ,7500,2000,0,1875",
    "p3,1775000000,Other charity,true,01HV7QK5C8D2F4G6H9J1KMN3PQ,7500,0,0,0",
    "p4,1775000000,AMF,true,01UNKNOWNFUNDRAISERZZZZZZZ,2000,500,0,500",
  ].join("\n");
  importPlatformDonationsCsv(db, remaining, "remaining.csv");
  const result = resolveDriveReviewIfReconciled(db, "Test Treasurer");

  assert.equal(result.resolved, true);
  assert.equal(result.reconciliation?.checks.every((check) => check.status === "pass"), true);
  assert.equal(result.reconciliation?.platform?.amfDonationPence, 12_500);
  assert.equal(result.reconciliation?.platform?.nonAmfDonationPence, 7_500);
  assert.equal(result.reconciliation?.platform?.contributionPence, 500);
  assert.equal(
    (db.prepare("SELECT needs_review AS needsReview FROM ledger_entries WHERE id = ?").get(flaggedId) as { needsReview: number }).needsReview,
    0,
  );
  const events = listLedgerReviewEvents(db, flaggedId);
  assert.equal(events.length, 1);
  assert.match(events[0]!.decisionNote, /passed all four drive controls/);
  assert.equal(events[0]!.actor, "Test Treasurer");

  const repeated = resolveDriveReviewIfReconciled(db, "Test Treasurer");
  assert.equal(repeated.resolved, true);
  assert.match(repeated.message, /no open drive attribution flag remains/);
  assert.equal(listLedgerReviewEvents(db, flaggedId).length, 1);
  db.close();
});

test("a fundraiser short by exactly its refunds is reported as a refund, not a bare difference", () => {
  const db = openMemoryDb();
  db.exec(`
    INSERT INTO chapters (id,name,aliases,status,is_national,notes) VALUES
      ('national','National','','active',1,''),
      ('cambridge','Cambridge','','active',0,''),
      ('durham','Durham','','active',0,''),
      ('other','Other','','active',0,'');
    INSERT INTO fundraisers (id,chapter_id,year,internal_name) VALUES
      ('01HV7QK3M2N8P4R6T9W1XYZ0AB','cambridge',2026,'Cambridge'),
      ('01HV7QK5C8D2F4G6H9J1KMN3PQ','durham',2026,'Durham'),
      ('01UNKNOWNFUNDRAISERZZZZZZZ','other',2026,'Other');
  `);
  importStripePaymentsCsv(db, readFileSync(STRIPE_FIXTURE, "utf8"), STRIPE_FIXTURE);
  const bankImportId = Number(db.prepare(
    "INSERT INTO imports (kind,filename,sha256,imported_at,row_count,notes) VALUES ('coop-bank','bank.csv','refund-diagnostic-bank','2026-04-24',1,'')",
  ).run().lastInsertRowid);
  const bankId = Number(db.prepare(
    `INSERT INTO bank_transactions
      (import_id,txn_date,payment_type,bank_reference,counterparty,amount_pence,dedupe_key,source_line)
     VALUES (?,'2026-04-24','','JOINRAISE.ORG','Stripe Payments UK',12392,'refund-diagnostic-payout',1)`,
  ).run(bankImportId).lastInsertRowid);
  const ledgerInsert = db.prepare(
    `INSERT INTO ledger_entries
      (entry_date,kind,chapter_id,fund,amount_pence,category,description,bank_transaction_id,transfer_group,source,needs_review,review_state,review_note,created_at)
     VALUES ('2026-04-24',?,?,?,?,?,?,?,?,?,?,?,?,'2026-04-24')`,
  );
  ledgerInsert.run(
    "external", "national", "amf_pass_through", 12500, "donation_income", "Drive donations",
    bankId, null, "test", 1, "blocked", "Needs platform attribution",
  );
  ledgerInsert.run("external", "national", "unrestricted", 500, "contribution_income", "Contributions", bankId, null, "test", 0, "decision_needed", "");

  // Durham's fixture charge is £150.00 with £75.00 refunded. This export counts
  // only the £75.00 Raise kept, a treatment a platform export may or may not
  // use -- the point of the test is that the message says so.
  const exportCsv = [
    PLATFORM_HEADER,
    "p1,1775000000,AMF,true,01HV7QK3M2N8P4R6T9W1XYZ0AB,3000,1000,500,750",
    "p2,1775000000,AMF,true,01HV7QK5C8D2F4G6H9J1KMN3PQ,7500,2000,0,1875",
    "p3,1775000000,AMF,true,01UNKNOWNFUNDRAISERZZZZZZZ,2000,500,0,500",
  ].join("\n");
  importPlatformDonationsCsv(db, exportCsv, "exports.csv");

  const result = resolveDriveReviewIfReconciled(db, "Test Treasurer");
  assert.equal(result.resolved, false);
  const selfCheck = result.reconciliation?.checks.find((check) => check.name.startsWith("Self-check"));
  assert.equal(selfCheck?.status, "fail");
  assert.match(selfCheck?.detail ?? "", /01HV7QK5C8D2F4G6H9J1KMN3PQ -£75\.00, exactly the £75\.00 refunded/);
  // Cambridge and the third fundraiser tie exactly, so neither is listed.
  assert.doesNotMatch(selfCheck?.detail ?? "", /01HV7QK3M2N8P4R6T9W1XYZ0AB/);
  db.close();
});

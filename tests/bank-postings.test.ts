import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { openMemoryDb, type Db } from "../src/db/index.ts";
import { postBankTransaction } from "../src/domain/bank-postings.ts";

let db: Db;

beforeEach(() => {
  db = openMemoryDb();
  db.prepare(
    `INSERT INTO chapters (id, name, aliases, status, is_national)
     VALUES ('national', 'National', '', 'active', 1),
            ('durham', 'Durham', '', 'active', 0)`,
  ).run();
  const importId = Number(
    db.prepare(
      `INSERT INTO imports (kind, filename, sha256, imported_at, row_count)
       VALUES ('coop-bank', 'test.csv', 'test-bank-posting', '2026-08-11T00:00:00Z', 1)`,
    ).run().lastInsertRowid,
  );
  db.prepare(
    `INSERT INTO bank_transactions
       (import_id, txn_date, payment_type, bank_reference, counterparty, amount_pence, dedupe_key, source_line)
     VALUES (?, '2026-08-11', 'Standing Order', 'AMF-TEST', 'AMF', -9000, 'bank-posting-test', 4)`,
  ).run(importId);
});

function bankId(): number {
  return (db.prepare(`SELECT id FROM bank_transactions`).get() as { id: number }).id;
}

describe("postBankTransaction", () => {
  test("requires chapter-restricted classification for sponsor money", () => {
    const before = (db.prepare("SELECT COUNT(*) AS count FROM ledger_entries").get() as { count: number }).count;
    const posting = { chapterId: "national", fund: "unrestricted" as const, amountPence: -9000, category: "sponsorship_income" as const, description: "Sponsor refund" };
    assert.throws(() => postBankTransaction(db, { bankTransactionId: bankId(), actor: "Treasurer", postings: [posting] }), /chapter's restricted fund/);
    assert.throws(() => postBankTransaction(db, { bankTransactionId: bankId(), actor: "Treasurer", postings: [{ ...posting, chapterId: "durham" }] }), /chapter's restricted fund/);
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM ledger_entries").get() as { count: number }).count, before);
  });
  test("posts a non-request bank row and records who classified it", () => {
    const result = postBankTransaction(db, {
      bankTransactionId: bankId(),
      actor: "treasurer@example.org",
      note: "Confirmed against AMF remittance",
      postings: [
        {
          chapterId: "durham",
          fund: "amf_pass_through",
          amountPence: -9000,
          category: "amf_transfer",
          description: "Durham match funding forwarded to AMF",
        },
      ],
    });

    assert.equal(result.ledgerEntryIds.length, 1);
    const entryId = result.ledgerEntryIds[0];
    assert.ok(entryId !== undefined);
    const entry = db
      .prepare(
        `SELECT entry_date AS entryDate, kind, chapter_id AS chapterId, fund, amount_pence AS amountPence,
                category, description, bank_transaction_id AS bankTransactionId, source
         FROM ledger_entries WHERE id = ?`,
      )
      .get(entryId) as Record<string, unknown>;
    assert.deepEqual({ ...entry }, {
      entryDate: "2026-08-11",
      kind: "external",
      chapterId: "durham",
      fund: "amf_pass_through",
      amountPence: -9000,
      category: "amf_transfer",
      description: "Durham match funding forwarded to AMF",
      bankTransactionId: bankId(),
      source: `manual-bank-posting:${result.eventId}`,
    });

    const audit = db
      .prepare(`SELECT actor, note FROM bank_posting_events WHERE id = ?`)
      .get(result.eventId) as { actor: string; note: string };
    assert.deepEqual({ ...audit }, { actor: "treasurer@example.org", note: "Confirmed against AMF remittance" });
  });

  test("supports an exact split across chapters and funds", () => {
    postBankTransaction(db, {
      bankTransactionId: bankId(),
      actor: "Treasurer",
      postings: [
        {
          chapterId: "durham",
          fund: "amf_pass_through",
          amountPence: -6000,
          category: "amf_transfer",
          description: "AMF liability paid",
        },
        {
          chapterId: "national",
          fund: "unrestricted",
          amountPence: -3000,
          category: "other_charity_transfer",
          description: "Additional unrestricted gift",
        },
      ],
    });

    const total = db
      .prepare(`SELECT CAST(SUM(amount_pence) AS INTEGER) AS total FROM ledger_entries WHERE bank_transaction_id = ?`)
      .get(bankId()) as { total: number };
    assert.equal(total.total, -9000);
  });

  test("a split that does not equal the bank row writes nothing", () => {
    assert.throws(
      () =>
        postBankTransaction(db, {
          bankTransactionId: bankId(),
          actor: "Treasurer",
          postings: [
            {
              chapterId: "durham",
              fund: "amf_pass_through",
              amountPence: -8999,
              category: "amf_transfer",
              description: "Wrong by a penny",
            },
          ],
        }),
      /must add back to the bank row exactly/,
    );
    assert.equal((db.prepare(`SELECT COUNT(*) AS count FROM ledger_entries WHERE bank_transaction_id=?`).get(bankId()) as { count: number }).count, 0);
    assert.equal((db.prepare(`SELECT COUNT(*) AS count FROM bank_posting_events`).get() as { count: number }).count, 0);
  });

  test("refuses to post a bank row twice", () => {
    const input = {
      bankTransactionId: bankId(),
      actor: "Treasurer",
      postings: [
        {
          chapterId: "durham",
          fund: "amf_pass_through" as const,
          amountPence: -9000,
          category: "amf_transfer" as const,
          description: "Paid onward",
        },
      ],
    };
    postBankTransaction(db, input);
    assert.throws(() => postBankTransaction(db, input), /already posted/);
    assert.equal((db.prepare(`SELECT COUNT(*) AS count FROM ledger_entries WHERE bank_transaction_id=?`).get(bankId()) as { count: number }).count, 1);
  });

  test("designated money must name its beneficiary", () => {
    assert.throws(
      () =>
        postBankTransaction(db, {
          bankTransactionId: bankId(),
          actor: "Treasurer",
          postings: [
            {
              chapterId: "national",
              fund: "designated",
              amountPence: -9000,
              category: "other_charity_transfer",
              description: "Paid another charity",
            },
          ],
        }),
      /must name the beneficiary charity/,
    );
  });

  test("a review flag must carry an explanation", () => {
    assert.throws(
      () =>
        postBankTransaction(db, {
          bankTransactionId: bankId(),
          actor: "Treasurer",
          postings: [
            {
              chapterId: "durham",
              fund: "amf_pass_through",
              amountPence: -9000,
              category: "amf_transfer",
              description: "Paid onward",
              needsReview: true,
            },
          ],
        }),
      /must explain what needs confirming/,
    );
  });
});

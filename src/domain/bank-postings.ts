import type { Db } from "../db/index.ts";
import { nowIso, transact } from "../db/index.ts";
import { isCategory, isFund, type Category, type Fund } from "./funds.ts";

/**
 * General posting for a bank row that did not originate as a payment request.
 *
 * This is the missing operational seam for sponsorship receipts, AMF
 * transfers, bank fees and similar transactions. The whole set of postings is
 * validated before anything is written, then the audit record and ledger rows
 * commit atomically. A partial classification is never allowed.
 */

export type ManualBankPosting = {
  readonly chapterId: string;
  readonly fund: Fund;
  readonly designatedTo?: string | undefined;
  readonly amountPence: number;
  readonly category: Category;
  readonly description: string;
  readonly needsReview?: boolean | undefined;
  readonly reviewNote?: string | undefined;
};

export type PostBankTransactionInput = {
  readonly bankTransactionId: number;
  readonly actor: string;
  readonly note?: string | undefined;
  readonly postings: readonly ManualBankPosting[];
};

export type PostBankTransactionResult = {
  readonly eventId: number;
  readonly ledgerEntryIds: readonly number[];
};

type BankRow = { readonly id: number; readonly txnDate: string; readonly amountPence: number };

function requireBankRow(db: Db, id: number): BankRow {
  const row = db
    .prepare(`SELECT id, txn_date AS txnDate, amount_pence AS amountPence FROM bank_transactions WHERE id = ?`)
    .get(id) as unknown as BankRow | undefined;
  if (row === undefined) throw new Error(`No such bank transaction ${id}.`);
  return row;
}

function validatePosting(db: Db, posting: ManualBankPosting, index: number): void {
  const label = `Posting ${index + 1}`;
  if (!Number.isInteger(posting.amountPence) || posting.amountPence === 0) {
    throw new Error(`${label} amount must be a non-zero whole number of pence.`);
  }
  if (!isFund(posting.fund)) throw new Error(`${label} has unknown fund ${JSON.stringify(posting.fund)}.`);
  if (!isCategory(posting.category)) {
    throw new Error(`${label} has unknown category ${JSON.stringify(posting.category)}.`);
  }
  const chapter = db.prepare(`SELECT id FROM chapters WHERE id = ?`).get(posting.chapterId) as
    | { id: string }
    | undefined;
  if (chapter === undefined) throw new Error(`${label} has unknown chapter ${JSON.stringify(posting.chapterId)}.`);
  if (posting.category === "sponsorship_income" && (posting.chapterId === "national" || posting.fund !== "chapter_restricted")) {
    throw new Error(`${label} sponsor contributions must be assigned to a chapter's restricted fund.`);
  }
  if (posting.description.trim() === "") throw new Error(`${label} needs a description.`);

  const designatedTo = posting.designatedTo?.trim() ?? "";
  if (posting.fund === "designated" && designatedTo === "") {
    throw new Error(`${label} uses the designated fund and must name the beneficiary charity.`);
  }
  if (posting.fund !== "designated" && designatedTo !== "") {
    throw new Error(`${label} may only name a beneficiary when the fund is designated.`);
  }
  if (posting.needsReview === true && (posting.reviewNote?.trim() ?? "") === "") {
    throw new Error(`${label} is marked for review and must explain what needs confirming.`);
  }
}

export function postBankTransaction(db: Db, input: PostBankTransactionInput): PostBankTransactionResult {
  if (!Number.isInteger(input.bankTransactionId) || input.bankTransactionId <= 0) {
    throw new Error("A valid bank transaction id is required.");
  }
  const actor = input.actor.trim();
  if (actor === "") throw new Error("The authenticated actor is required for the posting audit trail.");
  if (input.postings.length === 0) throw new Error("At least one ledger posting is required.");
  if (input.postings.length > 10) throw new Error("A bank row may be split into at most 10 postings.");

  const bankRow = requireBankRow(db, input.bankTransactionId);
  input.postings.forEach((posting, index) => validatePosting(db, posting, index));
  const total = input.postings.reduce((sum, posting) => sum + posting.amountPence, 0);
  if (total !== bankRow.amountPence) {
    throw new Error(
      `The postings total ${total}p but bank transaction ${bankRow.id} moved ${bankRow.amountPence}p. ` +
        "The split must add back to the bank row exactly.",
    );
  }

  return transact(db, () => {
    const alreadyPosted = db
      .prepare(`SELECT COUNT(*) AS count FROM ledger_entries WHERE bank_transaction_id = ?`)
      .get(bankRow.id) as { count: number };
    if (alreadyPosted.count > 0) throw new Error(`Bank transaction ${bankRow.id} is already posted.`);

    const event = db
      .prepare(
        `INSERT INTO bank_posting_events (bank_transaction_id, actor, note, posted_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(bankRow.id, actor, input.note?.trim() ?? "", nowIso());
    const eventId = Number(event.lastInsertRowid);

    const insert = db.prepare(
      `INSERT INTO ledger_entries
         (entry_date, kind, chapter_id, fund, designated_to, amount_pence, category, description,
          bank_transaction_id, transfer_group, source, needs_review, review_note, created_at)
       VALUES (?, 'external', ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
    );
    const ledgerEntryIds: number[] = [];
    for (const posting of input.postings) {
      const designatedTo = posting.fund === "designated" ? (posting.designatedTo ?? "").trim() : null;
      const result = insert.run(
        bankRow.txnDate,
        posting.chapterId,
        posting.fund,
        designatedTo,
        posting.amountPence,
        posting.category,
        posting.description.trim(),
        bankRow.id,
        `manual-bank-posting:${eventId}`,
        posting.needsReview === true ? 1 : 0,
        posting.needsReview === true ? posting.reviewNote?.trim() ?? "" : "",
        nowIso(),
      );
      ledgerEntryIds.push(Number(result.lastInsertRowid));
    }

    return { eventId, ledgerEntryIds };
  });
}

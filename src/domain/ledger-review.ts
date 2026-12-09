import type { Db } from "../db/index.ts";
import { nowIso, transact } from "../db/index.ts";
import { isCategory, isFund, type Category, type Fund } from "./funds.ts";

export type LedgerReviewEntry = {
  readonly id: number;
  readonly entryDate: string;
  readonly kind: string;
  readonly chapterId: string;
  readonly chapterName: string;
  readonly fund: Fund;
  readonly designatedTo: string | undefined;
  readonly category: Category;
  readonly description: string;
  readonly amountPence: number;
  readonly bankTransactionId: number | undefined;
  readonly transferGroup: string | undefined;
  readonly source: string;
  readonly reviewState: "decision_needed" | "evidence_needed" | "blocked";
  readonly needsReview: boolean;
  readonly reviewNote: string;
};

export type LedgerReviewEvent = {
  readonly id: number;
  readonly occurredAt: string;
  readonly actor: string;
  readonly action: "confirmed" | "reclassified";
  readonly decisionNote: string;
  readonly previousChapterId: string;
  readonly resultingChapterId: string;
  readonly previousFund: Fund;
  readonly resultingFund: Fund;
  readonly previousCategory: Category;
  readonly resultingCategory: Category;
  readonly previousDescription: string;
  readonly resultingDescription: string;
  readonly previousReviewNote: string;
};

type RawEntry = Omit<LedgerReviewEntry, "designatedTo" | "bankTransactionId" | "transferGroup" | "needsReview"> & {
  readonly designatedTo: string | null;
  readonly bankTransactionId: number | null;
  readonly transferGroup: string | null;
  readonly needsReview: number;
};

export function getLedgerReviewEntry(db: Db, id: number): LedgerReviewEntry | undefined {
  const row = db.prepare(
    `SELECT l.id, l.entry_date AS entryDate, l.kind, l.chapter_id AS chapterId, c.name AS chapterName,
            l.fund, l.designated_to AS designatedTo, l.category, l.description,
            l.amount_pence AS amountPence, l.bank_transaction_id AS bankTransactionId,
            l.transfer_group AS transferGroup, l.source, l.needs_review AS needsReview,
            l.review_state AS reviewState, l.review_note AS reviewNote
       FROM ledger_entries l JOIN chapters c ON c.id = l.chapter_id
      WHERE l.id = ?`,
  ).get(id) as unknown as RawEntry | undefined;
  if (row === undefined) return undefined;
  return {
    ...row,
    designatedTo: row.designatedTo ?? undefined,
    bankTransactionId: row.bankTransactionId ?? undefined,
    transferGroup: row.transferGroup ?? undefined,
    needsReview: row.needsReview === 1,
  };
}

export function listLedgerReviewEvents(db: Db, ledgerEntryId: number): LedgerReviewEvent[] {
  return db.prepare(
    `SELECT id, occurred_at AS occurredAt, actor, action, decision_note AS decisionNote,
            previous_chapter_id AS previousChapterId, resulting_chapter_id AS resultingChapterId,
            previous_fund AS previousFund, resulting_fund AS resultingFund,
            previous_category AS previousCategory, resulting_category AS resultingCategory,
            previous_description AS previousDescription, resulting_description AS resultingDescription,
            previous_review_note AS previousReviewNote
       FROM ledger_review_events WHERE ledger_entry_id = ?
      ORDER BY occurred_at DESC, id DESC`,
  ).all(ledgerEntryId) as unknown as LedgerReviewEvent[];
}

export function resolveLedgerReview(db: Db, input: {
  readonly ledgerEntryId: number;
  readonly actor: string;
  readonly decisionNote: string;
  readonly chapterId: string;
  readonly fund: string;
  readonly designatedTo?: string;
  readonly category: string;
  readonly description: string;
}): LedgerReviewEvent {
  const actor = input.actor.trim();
  const decisionNote = input.decisionNote.trim();
  const chapterId = input.chapterId.trim();
  const description = input.description.trim();
  const designatedToText = (input.designatedTo ?? "").trim();
  if (actor === "") throw new Error("Your signed-in identity is missing. Sign in again.");
  if (decisionNote === "") throw new Error("Explain the evidence or decision used to clear this flag.");
  if (description === "") throw new Error("The ledger description cannot be empty.");
  if (!isFund(input.fund)) throw new Error("Choose a valid fund.");
  if (!isCategory(input.category)) throw new Error("Choose a valid category.");
  const fund = input.fund;
  const category = input.category;
  if (db.prepare("SELECT 1 FROM chapters WHERE id = ?").get(chapterId) === undefined) throw new Error("Choose a valid chapter.");
  if (fund === "designated" && designatedToText === "") throw new Error("Name the beneficiary charity for designated money.");
  const designatedTo = fund === "designated" ? designatedToText : undefined;

  return transact(db, () => {
    const before = getLedgerReviewEntry(db, input.ledgerEntryId);
    if (before === undefined) throw new Error("This ledger entry does not exist.");
    if (!before.needsReview) throw new Error("This review flag has already been cleared.");
    const classificationChanged = before.chapterId !== chapterId || before.fund !== fund ||
      before.category !== category || before.description !== description || before.designatedTo !== designatedTo;
    if (before.kind !== "external" && classificationChanged) {
      throw new Error("Internal transfers can only be confirmed here. A different destination needs a balanced corrective transfer.");
    }
    const action: LedgerReviewEvent["action"] =
      classificationChanged ? "reclassified" : "confirmed";
    const occurredAt = nowIso();

    db.prepare(
      `UPDATE ledger_entries
          SET chapter_id = ?, fund = ?, designated_to = ?, category = ?, description = ?,
              needs_review = 0, review_note = ''
        WHERE id = ? AND needs_review = 1`,
    ).run(chapterId, fund, designatedTo ?? null, category, description, input.ledgerEntryId);

    const result = db.prepare(
      `INSERT INTO ledger_review_events
        (ledger_entry_id, occurred_at, actor, action, decision_note,
         previous_chapter_id, resulting_chapter_id, previous_fund, resulting_fund,
         previous_category, resulting_category, previous_description, resulting_description,
         previous_review_note)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      before.id, occurredAt, actor, action, decisionNote,
      before.chapterId, chapterId, before.fund, fund,
      before.category, category, before.description, description, before.reviewNote,
    );

    return {
      id: Number(result.lastInsertRowid), occurredAt, actor, action, decisionNote,
      previousChapterId: before.chapterId, resultingChapterId: chapterId,
      previousFund: before.fund, resultingFund: fund,
      previousCategory: before.category, resultingCategory: category,
      previousDescription: before.description, resultingDescription: description,
      previousReviewNote: before.reviewNote,
    };
  });
}

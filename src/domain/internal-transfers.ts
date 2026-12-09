import { randomUUID } from "node:crypto";
import type { Db } from "../db/index.ts";
import { nowIso, transact } from "../db/index.ts";
import { isRealDate } from "../core/dates.ts";
import { isCategory, isFund, type Category, type Fund } from "./funds.ts";

export type TransferSide = {
  readonly chapterId: string;
  readonly fund: Fund;
  readonly designatedTo?: string;
};

export type InternalTransferInput = {
  readonly entryDate: string;
  readonly amountPence: number;
  readonly from: TransferSide;
  readonly to: TransferSide;
  readonly category: Category;
  readonly reason: string;
  readonly actor: string;
};

export type InternalTransferResult = {
  readonly transferGroup: string;
  readonly fromEntryId: number;
  readonly toEntryId: number;
};

function validateSide(db: Db, side: TransferSide, label: string): string | null {
  if (db.prepare(`SELECT 1 FROM chapters WHERE id = ?`).get(side.chapterId) === undefined) {
    throw new Error(`${label} chapter does not exist.`);
  }
  if (!isFund(side.fund)) throw new Error(`${label} fund is not valid.`);
  const beneficiary = side.designatedTo?.trim() ?? "";
  if (side.fund === "designated" && beneficiary === "") throw new Error(`${label} designated fund needs a beneficiary charity.`);
  if (side.fund !== "designated" && beneficiary !== "") throw new Error(`${label} beneficiary is only valid for a designated fund.`);
  return side.fund === "designated" ? beneficiary : null;
}

/** Move notional cash without a bank leg, as two inseparable entries summing to zero. */
export function createInternalTransfer(db: Db, input: InternalTransferInput): InternalTransferResult {
  if (!isRealDate(input.entryDate)) throw new Error("Choose a valid transfer date.");
  if (!Number.isSafeInteger(input.amountPence) || input.amountPence <= 0) throw new Error("Transfer amount must be greater than zero.");
  if (!isCategory(input.category)) throw new Error("Choose a valid transfer category.");
  const reason = input.reason.trim();
  if (reason.length < 5) throw new Error("Explain why this transfer is being made.");
  const actor = input.actor.trim();
  if (actor === "") throw new Error("The authenticated actor is required for the audit trail.");
  const fromDesignated = validateSide(db, input.from, "Source");
  const toDesignated = validateSide(db, input.to, "Destination");
  if (input.from.chapterId === input.to.chapterId && input.from.fund === input.to.fund && fromDesignated === toDesignated) {
    throw new Error("Source and destination must be different.");
  }

  const available = db.prepare(
    `SELECT CAST(COALESCE(SUM(amount_pence), 0) AS INTEGER) AS balance
       FROM ledger_entries WHERE chapter_id = ? AND fund = ? AND COALESCE(designated_to, '') = ?`,
  ).get(input.from.chapterId, input.from.fund, fromDesignated ?? "") as { balance: number };
  if (available.balance < input.amountPence) throw new Error("The source does not have enough money available for this transfer.");

  return transact(db, () => {
    const transferGroup = `TRF-${input.entryDate}-${randomUUID()}`;
    const source = `internal-transfer:${actor}`;
    const insert = db.prepare(
      `INSERT INTO ledger_entries
       (entry_date, kind, chapter_id, fund, designated_to, amount_pence, category, description,
        bank_transaction_id, transfer_group, source, needs_review, review_note, created_at)
       VALUES (?, 'internal', ?, ?, ?, ?, ?, ?, NULL, ?, ?, 0, '', ?)`,
    );
    const from = insert.run(input.entryDate, input.from.chapterId, input.from.fund, fromDesignated, -input.amountPence, input.category, reason, transferGroup, source, nowIso());
    const to = insert.run(input.entryDate, input.to.chapterId, input.to.fund, toDesignated, input.amountPence, input.category, reason, transferGroup, source, nowIso());
    return { transferGroup, fromEntryId: Number(from.lastInsertRowid), toEntryId: Number(to.lastInsertRowid) };
  });
}

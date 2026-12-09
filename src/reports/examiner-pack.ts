import type { Db } from "../db/index.ts";
import { financialYearEnd, financialYearStart } from "../core/dates.ts";
import { formatPence } from "../core/money.ts";
import { chapterName } from "../domain/chapters.ts";
import { toCsv } from "./csv-writer.ts";
import { SAMPLE_DATA_NOTICE } from "./sample-notice.ts";

/**
 * The independent examiner pack: one export with the full year's transaction
 * list, receipt links, the approval trail, and each row's reconciliation
 * status — so year-end examination does not depend on reassembling receipts
 * and approvals from scattered spreadsheets and mailboxes.
 *
 * The approval trail and receipt link populate from payment requests that
 * flow through the request workflow. Rows that predate the workflow (such as
 * the reconstructed opening year) leave those columns empty; an empty column
 * is an honest reflection of
 * where the reconstruction migration currently stands, not a bug in this
 * report.
 */

export type ExaminerPackRow = {
  readonly date: string;
  readonly chapterId: string;
  readonly chapterName: string;
  readonly fund: string;
  readonly category: string;
  readonly description: string;
  readonly amountPence: number;
  readonly kind: string;
  readonly bankReference: string;
  readonly counterparty: string;
  readonly reconciliationStatus: string;
  readonly requestRef: string;
  readonly receiptUrl: string;
  readonly approvalTrail: string;
};

type LedgerJoinRow = {
  readonly date: string;
  readonly kind: string;
  readonly chapterId: string;
  readonly fund: string;
  readonly category: string;
  readonly description: string;
  readonly amountPence: number;
  readonly needsReview: number;
  readonly bankTransactionId: number | null;
  readonly counterparty: string | null;
  readonly bankReference: string | null;
  readonly requestId: number | null;
  readonly requestRef: string | null;
  readonly receiptUrl: string | null;
};

export function examinerPackRows(db: Db, financialYear: string): ExaminerPackRow[] {
  const startDate = financialYearStart(financialYear);
  const endDate = financialYearEnd(financialYear);

  const rows = db
    .prepare(
      `SELECT le.entry_date AS date,
              le.kind AS kind,
              le.chapter_id AS chapterId,
              le.fund AS fund,
              le.category AS category,
              le.description AS description,
              le.amount_pence AS amountPence,
              le.needs_review AS needsReview,
              le.bank_transaction_id AS bankTransactionId,
              bt.counterparty AS counterparty,
              bt.bank_reference AS bankReference,
              pr.id AS requestId,
              pr.ref AS requestRef,
              pr.receipt_url AS receiptUrl
       FROM ledger_entries le
       LEFT JOIN bank_transactions bt ON bt.id = le.bank_transaction_id
       LEFT JOIN payment_requests pr ON pr.bank_transaction_id = le.bank_transaction_id
       WHERE le.entry_date >= ? AND le.entry_date <= ?
       ORDER BY le.entry_date, le.id`,
    )
    .all(startDate, endDate) as unknown as LedgerJoinRow[];

  const trails = approvalTrailsByRequestId(db);

  return rows.map((row) => ({
    date: row.date,
    chapterId: row.chapterId,
    chapterName: chapterName(row.chapterId),
    fund: row.fund,
    category: row.category,
    description: row.description,
    amountPence: row.amountPence,
    kind: row.kind,
    bankReference: row.bankReference ?? "",
    counterparty: row.counterparty ?? "",
    reconciliationStatus: reconciliationStatus(row),
    requestRef: row.requestRef ?? "",
    receiptUrl: row.receiptUrl ?? "",
    approvalTrail: row.requestId === null ? "" : (trails.get(row.requestId) ?? ""),
  }));
}

function reconciliationStatus(row: LedgerJoinRow): string {
  const base =
    row.kind === "opening"
      ? "Opening balance"
      : row.kind === "internal"
        ? "Internal transfer (no bank leg)"
        : row.bankTransactionId === null
          ? "UNMATCHED — no bank transaction (should not happen; external entries must be bank-matched)"
          : "Bank-matched";
  return row.needsReview === 1 ? `${base} — needs review` : base;
}

/** One human-readable line per request_events row, grouped and ordered by request. */
function approvalTrailsByRequestId(db: Db): Map<number, string> {
  const events = db
    .prepare(
      `SELECT request_id AS requestId, at, actor, from_status AS fromStatus, to_status AS toStatus, note
       FROM request_events ORDER BY request_id, at`,
    )
    .all() as unknown as {
    requestId: number;
    at: string;
    actor: string;
    fromStatus: string;
    toStatus: string;
    note: string;
  }[];

  const byRequest = new Map<number, string[]>();
  for (const event of events) {
    const line = `${event.at} ${event.actor}: ${event.fromStatus === "" ? "(new)" : event.fromStatus} -> ${event.toStatus}${
      event.note === "" ? "" : ` (${event.note})`
    }`;
    const list = byRequest.get(event.requestId) ?? [];
    list.push(line);
    byRequest.set(event.requestId, list);
  }

  const trails = new Map<number, string>();
  for (const [requestId, list] of byRequest) trails.set(requestId, list.join(" | "));
  return trails;
}

export function examinerPackCsv(rows: readonly ExaminerPackRow[]): string {
  const headers = [
    "Date",
    "Chapter",
    "Fund",
    "Category",
    "Description",
    "Amount",
    "Type",
    "Bank reference",
    "Counterparty",
    "Reconciliation status",
    "Request ref",
    "Receipt link",
    "Approval trail",
  ];
  const csvRows = rows.map((row) => [
    row.date,
    row.chapterName,
    row.fund,
    row.category,
    row.description,
    formatPence(row.amountPence),
    row.kind,
    row.bankReference,
    row.counterparty,
    row.reconciliationStatus,
    row.requestRef,
    row.receiptUrl,
    row.approvalTrail,
  ]);
  csvRows.unshift([SAMPLE_DATA_NOTICE, ...Array.from({ length: headers.length - 1 }, () => "")]);
  return toCsv(headers, csvRows);
}

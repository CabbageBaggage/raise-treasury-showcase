import { RESTATED_LEDGER_SQL, isHistoricalAuditCorrection } from './historical-balances.ts';
import type { Db } from "../db/index.ts";
import { financialYearEnd, financialYearStart } from "../core/dates.ts";
import { isLiability, type Fund } from "./funds.ts";

export type ActivityMovement = "in" | "out" | "internal";

export type ActivityAllocation = {
  readonly ledgerId: number;
  readonly chapterId: string;
  readonly chapterName: string;
  readonly fund: string;
  readonly category: string;
  readonly description: string;
  readonly amountPence: number;
  readonly needsReview: number;
};

export type ActivityEvidence = {
  readonly label: string;
  readonly href: string;
};

export type ActivityItem = {
  readonly key: string;
  readonly entryDate: string;
  readonly movement: ActivityMovement;
  readonly title: string;
  readonly typeLabel: string;
  readonly amountPence: number;
  readonly bankReference: string;
  readonly allocations: readonly ActivityAllocation[];
  readonly evidence: readonly ActivityEvidence[];
  readonly restatesHistory?: boolean;
};

export type ActivityFilters = {
  readonly chapterId?: string;
  readonly category?: string;
  readonly movement?: ActivityMovement;
  readonly search?: string;
};

export type ChapterActivityBalance = {
  readonly spendablePence: number;
  readonly liabilityPence: number;
};

export type ChapterActivityPosition = {
  readonly chapterId: string;
  readonly financialYear: string;
  readonly opening: ChapterActivityBalance;
  readonly closing: ChapterActivityBalance;
  readonly asOfDate: string;
  readonly balanceAfterItem: ReadonlyMap<string, ChapterActivityBalance>;
};

type ChapterLedgerRow = {
  readonly id: number;
  readonly entryDate: string;
  readonly kind: "opening" | "external" | "internal";
  readonly fund: Fund;
  readonly amountPence: number;
  readonly bankTransactionId: number | null;
  readonly transferGroup: string | null;
};

function addToBalance(balance: ChapterActivityBalance, row: ChapterLedgerRow): ChapterActivityBalance {
  return isLiability(row.fund)
    ? { spendablePence: balance.spendablePence, liabilityPence: balance.liabilityPence + row.amountPence }
    : { spendablePence: balance.spendablePence + row.amountPence, liabilityPence: balance.liabilityPence };
}

/**
 * A chapter statement position for one financial year. The opening position
 * includes explicit opening rows dated on the first day of the year, while
 * each later balance is keyed to the same grouped movement shown in the UI.
 */
export function chapterActivityPosition(db: Db, chapterId: string, financialYear: string): ChapterActivityPosition {
  const start = financialYearStart(financialYear);
  const end = financialYearEnd(financialYear);
  const rows = db.prepare(
    `WITH restated AS (${RESTATED_LEDGER_SQL})
     SELECT id, effective_date AS entryDate, kind, fund, amount_pence AS amountPence,
            bank_transaction_id AS bankTransactionId, transfer_group AS transferGroup
       FROM restated
      WHERE chapter_id = ? AND effective_date <= ?
      ORDER BY effective_date, id`,
  ).all(chapterId, end) as unknown as ChapterLedgerRow[];

  let opening: ChapterActivityBalance = { spendablePence: 0, liabilityPence: 0 };
  for (const row of rows) {
    if (row.entryDate < start || (row.entryDate === start && row.kind === "opening")) opening = addToBalance(opening, row);
  }

  let running = opening;
  const balanceAfterItem = new Map<string, ChapterActivityBalance>();
  for (const row of rows) {
    if (row.entryDate < start || row.entryDate > end || row.kind === "opening") continue;
    running = addToBalance(running, row);
    const key = row.kind === "external" && row.bankTransactionId !== null
      ? `bank:${row.bankTransactionId}`
      : row.kind === "internal" && row.transferGroup !== null
        ? `transfer:${row.transferGroup}`
        : undefined;
    if (key !== undefined) balanceAfterItem.set(key, running);
  }

  const latest = rows.filter((row) => row.entryDate <= end).at(-1)?.entryDate ?? start;
  return { chapterId, financialYear, opening, closing: running, asOfDate: latest, balanceAfterItem };
}

type ExternalRow = ActivityAllocation & {
  readonly bankTransactionId: number;
  readonly entryDate: string;
  readonly bankAmountPence: number;
  readonly counterparty: string;
  readonly bankReference: string;
};

type RequestEvidenceRow = {
  readonly id: number;
  readonly ref: string;
  readonly bankTransactionId: number;
  readonly receiptId: number | null;
};

function externalItems(db: Db, financialYear: string): ActivityItem[] {
  const rows = db.prepare(
    `SELECT b.id AS bankTransactionId, b.txn_date AS entryDate, b.amount_pence AS bankAmountPence,
            b.counterparty AS counterparty, b.bank_reference AS bankReference,
            COALESCE(l.id, 0) AS ledgerId, COALESCE(l.chapter_id, '') AS chapterId,
            COALESCE(c.name, '') AS chapterName, COALESCE(l.fund, '') AS fund,
            COALESCE(l.category, '') AS category, COALESCE(l.description, '') AS description,
            COALESCE(l.amount_pence, 0) AS amountPence, COALESCE(l.needs_review, 0) AS needsReview
       FROM bank_transactions b
       LEFT JOIN ledger_entries l ON l.bank_transaction_id = b.id
       LEFT JOIN chapters c ON c.id = l.chapter_id
      WHERE b.txn_date >= ? AND b.txn_date <= ?
      ORDER BY b.txn_date DESC, b.id DESC, l.id`,
  ).all(financialYearStart(financialYear), financialYearEnd(financialYear)) as unknown as ExternalRow[];
  const evidenceRows = db.prepare(
    `SELECT id, ref, bank_transaction_id AS bankTransactionId, receipt_id AS receiptId
       FROM payment_requests WHERE bank_transaction_id IS NOT NULL`,
  ).all() as unknown as RequestEvidenceRow[];
  const evidenceByBank = new Map<number, RequestEvidenceRow[]>();
  for (const row of evidenceRows) {
    const current = evidenceByBank.get(row.bankTransactionId) ?? [];
    current.push(row);
    evidenceByBank.set(row.bankTransactionId, current);
  }

  const grouped = new Map<number, ExternalRow[]>();
  for (const row of rows) {
    const current = grouped.get(row.bankTransactionId) ?? [];
    current.push(row);
    grouped.set(row.bankTransactionId, current);
  }
  return [...grouped.values()].map((group) => {
    const first = group[0]!;
    const allocations = group.filter((row) => row.ledgerId !== 0).map((row) => ({
      ledgerId: row.ledgerId,
      chapterId: row.chapterId,
      chapterName: row.chapterName,
      fund: row.fund,
      category: row.category,
      description: row.description,
      amountPence: row.amountPence,
      needsReview: row.needsReview,
    }));
    const movement: ActivityMovement = first.bankAmountPence >= 0 ? "in" : "out";
    const restricted = allocations.length > 0 && allocations.every((row) => row.fund === "amf_pass_through" || row.fund === "designated");
    const typeLabel = movement === "in"
      ? (restricted ? "Restricted funds received" : "Money received")
      : (restricted ? "Passed to charity" : "Operating payment");
    const isAmfPayment = movement === "out" && allocations.length > 0 && allocations.every((row) => row.fund === "amf_pass_through");
    const title = isAmfPayment ? "Against Malaria Foundation" : first.counterparty.trim() || allocations[0]?.description || first.bankReference.trim() || "Bank transaction";
    const evidence: ActivityEvidence[] = [{ label: "Bank record", href: `/bank/${first.bankTransactionId}` }];
    for (const request of evidenceByBank.get(first.bankTransactionId) ?? []) {
      evidence.push({ label: request.receiptId === null ? `Request ${request.ref}` : `Request & receipt ${request.ref}`, href: `/requests/${request.id}` });
    }
    return {
      key: `bank:${first.bankTransactionId}`,
      entryDate: first.entryDate,
      movement,
      title,
      typeLabel,
      amountPence: Math.abs(first.bankAmountPence),
      bankReference: first.bankReference,
      allocations,
      evidence,
    };
  });
}

type InternalRow = ActivityAllocation & { readonly transferGroup: string; readonly entryDate: string };

function fundName(fund: string): string {
  if (fund === "amf_pass_through") return "AMF pass-through";
  if (fund === "chapter_restricted") return "Chapter-restricted";
  if (fund === "unrestricted") return "Unrestricted";
  if (fund === "designated") return "Designated charity funds";
  return fund.replaceAll("_", " ");
}

function internalItems(db: Db, financialYear: string): ActivityItem[] {
  const rows = db.prepare(
    `SELECT l.transfer_group AS transferGroup, l.entry_date AS entryDate, l.id AS ledgerId,
            l.chapter_id AS chapterId, c.name AS chapterName, l.fund AS fund,
            l.category AS category, l.description AS description, l.amount_pence AS amountPence,
            l.needs_review AS needsReview
       FROM ledger_entries l JOIN chapters c ON c.id = l.chapter_id
      WHERE l.kind = 'internal' AND l.entry_date >= ? AND l.entry_date <= ?
      ORDER BY l.entry_date DESC, l.id`,
  ).all(financialYearStart(financialYear), financialYearEnd(financialYear)) as unknown as InternalRow[];
  const grouped = new Map<string, InternalRow[]>();
  for (const row of rows) {
    const current = grouped.get(row.transferGroup) ?? [];
    current.push(row);
    grouped.set(row.transferGroup, current);
  }
  return [...grouped.entries()].map(([transferGroup, allocations]) => {
    const debits = allocations.filter((row) => row.amountPence < 0);
    const credits = allocations.filter((row) => row.amountPence > 0);
    const fromNames = [...new Set(debits.map((row) => row.chapterName))].sort();
    const toNames = [...new Set(credits.map((row) => row.chapterName))].sort();
    const from = fromNames.join(" + ") || "Internal account";
    const to = toNames.join(" + ") || "Internal account";
    const sameChapters = fromNames.length === toNames.length && fromNames.every((name, index) => name === toNames[index]);
    const title = sameChapters
      ? fromNames.length === 1
        ? `${from}: ${[...new Set(debits.map((row) => fundName(row.fund)))].join(" + ")} → ${[...new Set(credits.map((row) => fundName(row.fund)))].join(" + ")}`
        : `${from}: balance correction`
      : `${from} → ${to}`;
    return {
      key: `transfer:${transferGroup}`,
      entryDate: allocations[0]!.entryDate,
      movement: "internal",
      title,
      typeLabel: isHistoricalAuditCorrection(transferGroup) ? "Historical audit correction" : "Internal movement",
      restatesHistory: isHistoricalAuditCorrection(transferGroup),
      amountPence: allocations.filter((row) => row.amountPence > 0).reduce((sum, row) => sum + row.amountPence, 0),
      bankReference: transferGroup,
      allocations,
      evidence: [],
    };
  });
}

function includesSearch(item: ActivityItem, search: string): boolean {
  const haystack = [
    item.title,
    item.typeLabel,
    item.bankReference,
    ...item.allocations.flatMap((row) => [row.chapterName, row.fund, row.category, row.description]),
  ].join(" ").toLowerCase();
  return haystack.includes(search.toLowerCase());
}

export function activityItems(db: Db, financialYear: string, filters: ActivityFilters = {}): ActivityItem[] {
  return [...externalItems(db, financialYear), ...internalItems(db, financialYear)]
    .filter((item) => filters.movement === undefined || item.movement === filters.movement)
    .filter((item) => filters.chapterId === undefined || item.allocations.some((row) => row.chapterId === filters.chapterId))
    .filter((item) => filters.category === undefined || item.allocations.some((row) => row.category === filters.category))
    .filter((item) => filters.search === undefined || includesSearch(item, filters.search))
    .sort((a, b) => b.entryDate.localeCompare(a.entryDate) || b.key.localeCompare(a.key));
}

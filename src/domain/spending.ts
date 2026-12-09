import type { Db } from "../db/index.ts";
import { financialYearEnd, financialYearOf, financialYearStart } from "../core/dates.ts";

export type SpendingSlice = {
  readonly key: string;
  readonly label: string;
  readonly amountPence: number;
  readonly paymentCount: number;
};

export type SpendingSummary = {
  readonly financialYear: string;
  readonly chapterId: string | undefined;
  readonly operatingPence: number;
  readonly operatingPaymentCount: number;
  readonly passedOnwardPence: number;
  readonly passedOnwardPaymentCount: number;
  readonly totalCashOutPence: number;
  readonly monthly: readonly SpendingSlice[];
  readonly byChapter: readonly SpendingSlice[];
  readonly byCategory: readonly SpendingSlice[];
  readonly passedOnwardByDestination: readonly SpendingSlice[];
};

export type SpendingTransaction = {
  readonly id: number;
  readonly bankTransactionId: number;
  readonly entryDate: string;
  readonly chapterId: string;
  readonly chapterName: string;
  readonly category: string;
  readonly description: string;
  readonly counterparty: string | null;
  readonly amountPence: number;
  readonly needsReview: number;
};

export type SpendingTransactionFilters = {
  readonly chapterId?: string;
  readonly category?: string;
};

const MONTH_LABELS = ["Aug", "Sep", "Oct", "Nov", "Dec", "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul"] as const;

function filterSql(chapterId: string | undefined): { sql: string; params: string[] } {
  return chapterId === undefined ? { sql: "", params: [] } : { sql: " AND l.chapter_id = ?", params: [chapterId] };
}

const PASSED_ONWARD_FUNDS = "'amf_pass_through','designated'";

/**
 * Operating expenditure means negative external ledger entries paid from
 * Raise-controlled funds. Restricted money held for a charity is cash out, but
 * not a cost of running Raise, so it is reported separately as passed onward.
 * Internal transfers remain excluded from both measures.
 */
export function spendingSummary(db: Db, financialYear: string, chapterId?: string): SpendingSummary {
  const start = financialYearStart(financialYear);
  const end = financialYearEnd(financialYear);
  const filter = filterSql(chapterId);
  const baseParams = [start, end, ...filter.params];
  const totals = db.prepare(
    `SELECT CAST(COALESCE(SUM(-l.amount_pence), 0) AS INTEGER) AS totalCashOut,
            CAST(COALESCE(SUM(CASE WHEN l.fund NOT IN (${PASSED_ONWARD_FUNDS}) THEN -l.amount_pence ELSE 0 END), 0) AS INTEGER) AS operating,
            COUNT(DISTINCT CASE WHEN l.fund NOT IN (${PASSED_ONWARD_FUNDS}) THEN l.bank_transaction_id END) AS operatingPaymentCount,
            CAST(COALESCE(SUM(CASE WHEN l.fund IN (${PASSED_ONWARD_FUNDS}) THEN -l.amount_pence ELSE 0 END), 0) AS INTEGER) AS passedOnward,
            COUNT(DISTINCT CASE WHEN l.fund IN (${PASSED_ONWARD_FUNDS}) THEN l.bank_transaction_id END) AS passedOnwardPaymentCount
       FROM ledger_entries l
      WHERE l.kind = 'external' AND l.amount_pence < 0
        AND l.entry_date >= ? AND l.entry_date <= ?${filter.sql}`,
  ).get(...baseParams) as {
    totalCashOut: number;
    operating: number;
    operatingPaymentCount: number;
    passedOnward: number;
    passedOnwardPaymentCount: number;
  };

  const monthlyRows = db.prepare(
    `SELECT substr(l.entry_date, 1, 7) AS month,
            CAST(SUM(-l.amount_pence) AS INTEGER) AS amountPence,
            COUNT(DISTINCT l.bank_transaction_id) AS paymentCount
       FROM ledger_entries l
      WHERE l.kind = 'external' AND l.amount_pence < 0
        AND l.fund NOT IN (${PASSED_ONWARD_FUNDS})
        AND l.entry_date >= ? AND l.entry_date <= ?${filter.sql}
      GROUP BY substr(l.entry_date, 1, 7)`,
  ).all(...baseParams) as unknown as Array<{ month: string; amountPence: number; paymentCount: number }>;
  const monthlyMap = new Map(monthlyRows.map((row) => [row.month, row]));
  const startYear = Number(financialYear.split("/")[0]);
  const monthly = MONTH_LABELS.map((label, index) => {
    const monthIndex = (index + 7) % 12;
    const year = index < 5 ? startYear : startYear + 1;
    const key = `${year}-${String(monthIndex + 1).padStart(2, "0")}`;
    const row = monthlyMap.get(key);
    return { key, label, amountPence: row?.amountPence ?? 0, paymentCount: row?.paymentCount ?? 0 };
  });

  const byChapter = db.prepare(
    `SELECT l.chapter_id AS key, c.name AS label,
            CAST(SUM(-l.amount_pence) AS INTEGER) AS amountPence,
            COUNT(DISTINCT l.bank_transaction_id) AS paymentCount
       FROM ledger_entries l JOIN chapters c ON c.id = l.chapter_id
      WHERE l.kind = 'external' AND l.amount_pence < 0
        AND l.fund NOT IN (${PASSED_ONWARD_FUNDS})
        AND l.entry_date >= ? AND l.entry_date <= ?${filter.sql}
      GROUP BY l.chapter_id, c.name ORDER BY amountPence DESC, c.name`,
  ).all(...baseParams) as unknown as SpendingSlice[];

  const byCategory = db.prepare(
    `SELECT l.category AS key, l.category AS label,
            CAST(SUM(-l.amount_pence) AS INTEGER) AS amountPence,
            COUNT(DISTINCT l.bank_transaction_id) AS paymentCount
       FROM ledger_entries l
      WHERE l.kind = 'external' AND l.amount_pence < 0
        AND l.fund NOT IN (${PASSED_ONWARD_FUNDS})
        AND l.entry_date >= ? AND l.entry_date <= ?${filter.sql}
      GROUP BY l.category ORDER BY amountPence DESC, l.category`,
  ).all(...baseParams) as unknown as SpendingSlice[];

  const destinationExpression = `CASE
    WHEN l.fund = 'amf_pass_through' THEN 'Against Malaria Foundation'
    ELSE COALESCE(NULLIF(l.designated_to, ''), 'Other designated funds')
  END`;
  const passedOnwardByDestination = db.prepare(
    `SELECT CASE WHEN l.fund = 'amf_pass_through' THEN 'amf' ELSE 'designated:' || COALESCE(l.designated_to, 'other') END AS key,
            ${destinationExpression} AS label,
            CAST(SUM(-l.amount_pence) AS INTEGER) AS amountPence,
            COUNT(DISTINCT l.bank_transaction_id) AS paymentCount
       FROM ledger_entries l
      WHERE l.kind = 'external' AND l.amount_pence < 0
        AND l.fund IN (${PASSED_ONWARD_FUNDS})
        AND l.entry_date >= ? AND l.entry_date <= ?${filter.sql}
      GROUP BY key, label ORDER BY amountPence DESC, label`,
  ).all(...baseParams) as unknown as SpendingSlice[];

  return {
    financialYear,
    chapterId,
    operatingPence: totals.operating,
    operatingPaymentCount: totals.operatingPaymentCount,
    passedOnwardPence: totals.passedOnward,
    passedOnwardPaymentCount: totals.passedOnwardPaymentCount,
    totalCashOutPence: totals.totalCashOut,
    monthly,
    byChapter,
    byCategory,
    passedOnwardByDestination,
  };
}

export function spendingTransactions(db: Db, financialYear: string, filters: SpendingTransactionFilters = {}): SpendingTransaction[] {
  const clauses = [
    "l.kind = 'external'",
    "l.amount_pence < 0",
    `l.fund NOT IN (${PASSED_ONWARD_FUNDS})`,
    "l.entry_date >= ?",
    "l.entry_date <= ?",
  ];
  const params = [financialYearStart(financialYear), financialYearEnd(financialYear)];
  if (filters.chapterId !== undefined) {
    clauses.push("l.chapter_id = ?");
    params.push(filters.chapterId);
  }
  if (filters.category !== undefined) {
    clauses.push("l.category = ?");
    params.push(filters.category);
  }
  return db.prepare(
    `SELECT l.id AS id, l.bank_transaction_id AS bankTransactionId, l.entry_date AS entryDate,
            l.chapter_id AS chapterId, c.name AS chapterName, l.category AS category,
            l.description AS description, bt.counterparty AS counterparty,
            CAST(-l.amount_pence AS INTEGER) AS amountPence, l.needs_review AS needsReview
       FROM ledger_entries l
       JOIN chapters c ON c.id = l.chapter_id
       JOIN bank_transactions bt ON bt.id = l.bank_transaction_id
      WHERE ${clauses.join(" AND ")}
      ORDER BY l.entry_date DESC, l.id DESC`,
  ).all(...params) as unknown as SpendingTransaction[];
}

export function availableFinancialYears(db: Db, today = new Date().toISOString().slice(0, 10)): string[] {
  const years = new Set<string>([financialYearOf(today)]);
  const rows = db.prepare("SELECT DISTINCT entry_date AS entryDate FROM ledger_entries ORDER BY entry_date DESC").all() as unknown as Array<{ entryDate: string }>;
  for (const row of rows) years.add(financialYearOf(row.entryDate));
  return [...years].sort().reverse();
}

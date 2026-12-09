import { RESTATED_LEDGER_SQL } from '../domain/historical-balances.ts';
import type { Db } from "../db/index.ts";
import { financialYearEnd, financialYearOf, financialYearStart } from "../core/dates.ts";
import { formatPence, type Pence } from "../core/money.ts";
import { CATEGORIES, type Category, type Fund } from "../domain/funds.ts";
import { toCsv } from "./csv-writer.ts";
import { SAMPLE_DATA_DETAIL, SAMPLE_DATA_NOTICE } from "./sample-notice.ts";

/**
 * The Charity Commission receipts & payments account, in the shape of the
 * charity's annual accounts workbook — the template this system reproduces
 * for FY25/26 onward.
 *
 * That template has four tabs. This file builds the same four, each as its
 * own CSV (an .xlsx workbook is deliberately not attempted here):
 *
 *   1. Formatted Accounts   — receipts/payments by category, Unrestricted /
 *                             Restricted / Endowment / Total / Last year.
 *   2. All Transactions     — the year's ledger, with a running balance.
 *   3. Accounts Summary     — the same figures pivoted to a plain category ×
 *                             fund table (no Endowment/Last year columns).
 *   4. Accounts Notes       — the treasurer statement and numbered notes.
 *
 * The risk with any hand-maintained multi-tab workbook is that its tabs drift
 * apart: an item posted as paid in one tab and carried as a liability in
 * another makes "closing cash" disagree between them. That cannot happen
 * here because there is exactly one source — the fund-tagged ledger — and
 * every figure on every tab is a query over it. Liabilities (AMF
 * pass-through + Designated) are additionally broken out as their own line,
 * rather than folded into "Restricted", so a reader can always see how much
 * of "Restricted" is actually spendable by a chapter versus owed onward to
 * someone else.
 *
 * "Restricted" here follows the definition used in the accounts notes:
 * "donations to charities + money allocated to specific chapters" —
 * i.e. chapter_restricted + amf_pass_through + designated combined. Endowment
 * is always zero; the sample books hold no endowment fund.
 *
 * Every tab opens with SAMPLE_DATA_NOTICE so a downloaded CSV identifies the
 * synthetic books on its face.
 */

// --------------------------------------------------------------- FY24/25 ("Last year") comparatives
//
// SYNTHETIC DATA: illustrative comparatives for the public showcase, standing
// in for figures that would be transcribed from the prior year's finalised
// accounts. That is the historical record for a year this system has no
// ledger for (Phase 1 reconstruction starts at the FY25/26 opening, 1 Aug
// 2025) — it is a fixed comparative, not something to re-derive, the same
// way src/reconstruction/opening.ts treats the FY24/25 closing balance as a
// carried anchor rather than a computed one.
//
// A prior-year workbook typically splits receipts/payments Unrestricted vs
// Restricted only at the TOTAL level, not per category. So no fabricated
// per-category U/R split is offered: "Last year"
// is a single total-only comparative, which is what a standard CC16a
// Receipts and Payments account shows in that column regardless.
const FY2425_LAST_YEAR_TOTALS_PENCE: Readonly<Partial<Record<Category, Pence>>> = {
  sponsorship_income: 112_500, // "Chapter Contributions" £1,125.00
  donation_income: 984_000, // "Donations designated to other charities" £9,840.00
  contribution_income: 98_000, // "Donations for Raise's operations" £980.00
  interest_income: 0,
  amf_transfer: 2_315_640, // "AMF": sample prior-year total, net of fees
  other_charity_transfer: 41_000, // three other designated charities plus the £80 designated gift
  chapter_activity: 143_200, // "Chapter Activities" £1,432.00
  technology: 3_600, // "Technology" £36.00
  insurance: 0,
  payment_fees: 38_900, // "Stripe fees" £389.00
  independent_examination: 55_000, // "Independent Examination" £550.00
};

const CATEGORY_LABELS: Readonly<Record<Category, string>> = {
  opening_balance: "Opening balance brought forward",
  donation_income: "Donations for AMF (drive proceeds)",
  match_funding_income: "Matched funding received",
  contribution_income: "Contributions to Raise's operations",
  sponsorship_income: "Chapter sponsorship & contributions",
  grant_income: "Grants",
  interest_income: "Bank interest",
  amf_transfer: "Transferred to the Against Malaria Foundation",
  other_charity_transfer: "Transferred to other designated charities",
  chapter_activity: "Chapter activities",
  technology: "Technology",
  insurance: "Insurance",
  payment_fees: "Payment processing fees",
  bank_charges: "Bank charges",
  independent_examination: "Independent examination",
  budget_allocation: "Internal transfer: budget allocation",
  reclassification: "Internal transfer: reclassification",
  other: "Other",
};

const RESTRICTED_FUNDS: readonly Fund[] = ["chapter_restricted", "amf_pass_through", "designated"];

export type FundColumns = {
  readonly unrestrictedPence: Pence;
  readonly restrictedPence: Pence;
  readonly endowmentPence: Pence;
  readonly totalPence: Pence;
};

export type AccountsLine = FundColumns & {
  readonly category: Category;
  readonly label: string;
  readonly lastYearPence: Pence | undefined;
};

export type AccountsReport = {
  readonly financialYear: string;
  readonly startDate: string;
  readonly endDate: string;
  readonly receipts: readonly AccountsLine[];
  readonly receiptsTotal: FundColumns;
  readonly payments: readonly AccountsLine[];
  readonly paymentsTotal: FundColumns;
  readonly netMovement: FundColumns;
  readonly transfers: readonly AccountsLine[];
  readonly openingCash: FundColumns;
  readonly closingCash: FundColumns;
  readonly liabilities: { readonly amfPassThroughPence: Pence; readonly designatedPence: Pence; readonly totalPence: Pence };
  readonly chapterRestrictedPence: Pence;
};

/** The financial year of the most recent ledger entry — the sensible default for "this year's accounts". */
export function defaultFinancialYear(db: Db): string {
  const row = db.prepare("SELECT MAX(entry_date) AS lastDate FROM ledger_entries").get() as { lastDate: string | null };
  return row.lastDate === null ? financialYearOf(new Date().toISOString().slice(0, 10)) : financialYearOf(row.lastDate);
}

export function buildAccountsReport(db: Db, financialYear: string): AccountsReport {
  const startDate = financialYearStart(financialYear);
  const endDate = financialYearEnd(financialYear);

  const openingCash = fundColumnsFromRows(queryOpeningCash(db, startDate));

  const byCategory = queryByCategoryFund(db, startDate, endDate, "external");
  const receipts: AccountsLine[] = [];
  const payments: AccountsLine[] = [];

  for (const category of CATEGORIES) {
    if (category === "opening_balance" || category === "budget_allocation" || category === "reclassification") continue;
    const rows = byCategory.filter((row) => row.category === category);
    if (rows.length === 0) continue;
    const columns = fundColumnsFromRows(rows);
    const line: AccountsLine = {
      category,
      label: CATEGORY_LABELS[category],
      lastYearPence: FY2425_LAST_YEAR_TOTALS_PENCE[category],
      ...columns,
    };
    if (columns.totalPence >= 0) receipts.push(line);
    else payments.push(negateLine(line));
  }

  // Every kind='internal' category, not a hand-picked subset: an internal
  // transfer group's two legs are not necessarily tagged with the same
  // category (e.g. TRF-2026-05-19-CAMBRIDGE-MATCH posts a 'reclassification'
  // leg out of Cambridge and a 'match_funding_income' leg into AMF
  // pass-through). Restricting this section to only 'budget_allocation' and
  // 'reclassification' silently dropped the other legs from the transfers
  // total, which broke the closing-cash figure below by exactly the size of
  // the dropped leg — caught by cross-checking against the reconstructed
  // ledger's known closing balance while building this report.
  const transferRows = queryByCategoryFund(db, startDate, endDate, "internal");
  const transfers: AccountsLine[] = [];
  for (const category of CATEGORIES) {
    const rows = transferRows.filter((row) => row.category === category);
    if (rows.length === 0) continue;
    transfers.push({
      category,
      label: CATEGORY_LABELS[category],
      lastYearPence: undefined,
      ...fundColumnsFromRows(rows),
    });
  }

  const receiptsTotal = sumColumns(receipts);
  const paymentsTotal = sumColumns(payments);
  const netMovement = subtractColumns(receiptsTotal, paymentsTotal);
  const transfersTotal = sumColumns(transfers);
  const closingCash = addColumns(addColumns(openingCash, netMovement), transfersTotal);

  // Liabilities carried at the end of the year: everything ever posted to that
  // fund, up to and including this FY's close (not just this year's movement).
  const amfPassThroughPence = closingFundBalance(db, endDate, "amf_pass_through");
  const designatedPence = closingFundBalance(db, endDate, "designated");

  return {
    financialYear,
    startDate,
    endDate,
    receipts,
    receiptsTotal,
    payments,
    paymentsTotal,
    netMovement,
    transfers,
    openingCash,
    closingCash,
    liabilities: {
      amfPassThroughPence,
      designatedPence,
      totalPence: amfPassThroughPence + designatedPence,
    },
    chapterRestrictedPence: closingFundBalance(db, endDate, "chapter_restricted"),
  };
}

/** Balance of a single fund across ALL time up to and including `asOfDate` — not just this FY's movement. */
function closingFundBalance(db: Db, asOfDate: string, fund: Fund): Pence {
  const row = db
    .prepare(
      `WITH restated AS (${RESTATED_LEDGER_SQL})
       SELECT CAST(COALESCE(SUM(amount_pence), 0) AS INTEGER) AS total
       FROM restated WHERE fund = ? AND effective_date <= ?`,
    )
    .get(fund, asOfDate) as { total: number };
  return row.total;
}

/**
 * "Cash funds brought forward" for a financial year starting `startDate`.
 *
 * This is deliberately NOT just "the kind='opening' rows dated within this
 * FY": that only happens to work for FY25/26, because the Phase 1
 * reconstruction seeds its opening rows on 2025-08-01, which IS that FY's
 * own start date. For any later financial year, the correct opening balance
 * is the running total of every ledger entry dated before that year's start
 * — i.e. the previous year's closing balance, whatever kind of entry it grew
 * from. The `kind = 'opening'` rows are folded in via the second half of the
 * WHERE clause purely to cover the inaugural year, where they sit ON the
 * boundary date rather than before it.
 */
function queryOpeningCash(db: Db, startDate: string): CategoryFundRow[] {
  return db
    .prepare(
      `WITH restated AS (${RESTATED_LEDGER_SQL})
       SELECT category, fund, CAST(COALESCE(SUM(amount_pence), 0) AS INTEGER) AS totalPence
       FROM restated
       WHERE effective_date < ? OR (effective_date = ? AND kind = 'opening')
       GROUP BY category, fund`,
    )
    .all(startDate, startDate) as unknown as CategoryFundRow[];
}

type CategoryFundRow = { readonly category: string; readonly fund: string; readonly totalPence: number };

function queryByCategoryFund(db: Db, startDate: string, endDate: string, kind: "external" | "internal"): CategoryFundRow[] {
  const params: (string | number)[] = [startDate, endDate, kind];
  return db
    .prepare(
      `WITH restated AS (${RESTATED_LEDGER_SQL})
       SELECT category, fund, CAST(COALESCE(SUM(amount_pence), 0) AS INTEGER) AS totalPence
       FROM restated
       WHERE effective_date >= ? AND effective_date <= ? AND kind = ?
       GROUP BY category, fund`,
    )
    .all(...params) as unknown as CategoryFundRow[];
}

function fundColumnsFromRows(rows: readonly CategoryFundRow[]): FundColumns {
  let unrestrictedPence = 0;
  let restrictedPence = 0;
  for (const row of rows) {
    if (row.fund === "unrestricted") unrestrictedPence += row.totalPence;
    else if ((RESTRICTED_FUNDS as readonly string[]).includes(row.fund)) restrictedPence += row.totalPence;
  }
  return { unrestrictedPence, restrictedPence, endowmentPence: 0, totalPence: unrestrictedPence + restrictedPence };
}

function sumColumns(lines: readonly FundColumns[]): FundColumns {
  return lines.reduce(
    (total, line) => ({
      unrestrictedPence: total.unrestrictedPence + line.unrestrictedPence,
      restrictedPence: total.restrictedPence + line.restrictedPence,
      endowmentPence: total.endowmentPence + line.endowmentPence,
      totalPence: total.totalPence + line.totalPence,
    }),
    { unrestrictedPence: 0, restrictedPence: 0, endowmentPence: 0, totalPence: 0 },
  );
}

function addColumns(a: FundColumns, b: FundColumns): FundColumns {
  return {
    unrestrictedPence: a.unrestrictedPence + b.unrestrictedPence,
    restrictedPence: a.restrictedPence + b.restrictedPence,
    endowmentPence: a.endowmentPence + b.endowmentPence,
    totalPence: a.totalPence + b.totalPence,
  };
}

function subtractColumns(a: FundColumns, b: FundColumns): FundColumns {
  return {
    unrestrictedPence: a.unrestrictedPence - b.unrestrictedPence,
    restrictedPence: a.restrictedPence - b.restrictedPence,
    endowmentPence: a.endowmentPence - b.endowmentPence,
    totalPence: a.totalPence - b.totalPence,
  };
}

/** Payments are stored as negative ledger amounts; the template shows them as positive figures. */
function negateLine(line: AccountsLine): AccountsLine {
  return {
    ...line,
    unrestrictedPence: -line.unrestrictedPence,
    restrictedPence: -line.restrictedPence,
    endowmentPence: -line.endowmentPence,
    totalPence: -line.totalPence,
    lastYearPence: line.lastYearPence === undefined ? undefined : line.lastYearPence,
  };
}

// -------------------------------------------------------------------- CSV: tab 1, Formatted Accounts

export function formattedAccountsCsv(report: AccountsReport): string {
  const headers = ["Category", "Unrestricted", "Restricted", "Endowment", "Total", "Last year"];
  const rows: (string | number)[][] = [];

  rows.push([SAMPLE_DATA_NOTICE, "", "", "", "", ""]);
  rows.push([SAMPLE_DATA_DETAIL, "", "", "", "", ""]);
  rows.push([]);

  rows.push(["RECEIPTS", "", "", "", "", ""]);
  for (const line of report.receipts) rows.push(lineRow(line));
  rows.push(totalRow("Total receipts", report.receiptsTotal, sumLastYear(report.receipts)));
  rows.push([]);

  rows.push(["PAYMENTS", "", "", "", "", ""]);
  for (const line of report.payments) rows.push(lineRow(line));
  rows.push(totalRow("Total payments", report.paymentsTotal, sumLastYear(report.payments)));
  rows.push([]);

  rows.push(totalRow("Net movement in funds", report.netMovement, undefined));
  rows.push([]);

  if (report.transfers.length > 0) {
    rows.push(["TRANSFERS BETWEEN FUNDS (no bank leg)", "", "", "", "", ""]);
    for (const line of report.transfers) rows.push(lineRow(line));
    rows.push([]);
  }

  rows.push(totalRow(`Cash funds brought forward (1 Aug)`, report.openingCash, undefined));
  rows.push(totalRow(`Cash funds carried forward (31 Jul)`, report.closingCash, undefined));
  rows.push([]);

  rows.push(["STATEMENT OF LIABILITIES AT YEAR END", "", "", "", "", ""]);
  rows.push([
    "AMF pass-through (owed onward, never a balance)",
    "",
    formatPence(report.liabilities.amfPassThroughPence),
    "",
    formatPence(report.liabilities.amfPassThroughPence),
    "",
  ]);
  rows.push([
    "Designated to other charities",
    "",
    formatPence(report.liabilities.designatedPence),
    "",
    formatPence(report.liabilities.designatedPence),
    "",
  ]);
  rows.push([
    "Total liabilities",
    "",
    formatPence(report.liabilities.totalPence),
    "",
    formatPence(report.liabilities.totalPence),
    "",
  ]);
  rows.push([
    "Of which chapter-restricted (spendable by chapters)",
    "",
    formatPence(report.chapterRestrictedPence),
    "",
    formatPence(report.chapterRestrictedPence),
    "",
  ]);

  return toCsv(headers, rows);
}

function lineRow(line: AccountsLine): (string | number)[] {
  return [
    line.label,
    formatPence(line.unrestrictedPence),
    formatPence(line.restrictedPence),
    formatPence(line.endowmentPence),
    formatPence(line.totalPence),
    line.lastYearPence === undefined ? "" : formatPence(line.lastYearPence),
  ];
}

function totalRow(label: string, columns: FundColumns, lastYearPence: Pence | undefined): (string | number)[] {
  return [
    label,
    formatPence(columns.unrestrictedPence),
    formatPence(columns.restrictedPence),
    formatPence(columns.endowmentPence),
    formatPence(columns.totalPence),
    lastYearPence === undefined ? "" : formatPence(lastYearPence),
  ];
}

function sumLastYear(lines: readonly AccountsLine[]): Pence | undefined {
  const known = lines.map((line) => line.lastYearPence).filter((pence): pence is Pence => pence !== undefined);
  return known.length === 0 ? undefined : known.reduce((total, pence) => total + pence, 0);
}

// -------------------------------------------------------------------- CSV: tab 2, All Transactions

type TransactionRow = {
  readonly date: string;
  readonly counterparty: string;
  readonly description: string;
  readonly kind: string;
  readonly chapterId: string;
  readonly fund: string;
  readonly category: string;
  readonly amountPence: number;
  readonly runningBalancePence: number;
  readonly bankReference: string;
  readonly needsReview: number;
  readonly reviewNote: string;
};

export function allTransactionsCsv(db: Db, financialYear: string): string {
  const startDate = financialYearStart(financialYear);
  const endDate = financialYearEnd(financialYear);

  // The running balance is computed over ALL ledger history (a window function
  // ordered by date then id), then filtered to this FY's rows for display —
  // otherwise the balance would misleadingly reset to zero at the FY boundary.
  const rows = db
    .prepare(
      `SELECT le.entry_date AS date,
              COALESCE(bt.counterparty, '') AS counterparty,
              le.description AS description,
              le.kind AS kind,
              le.chapter_id AS chapterId,
              le.fund AS fund,
              le.category AS category,
              le.amount_pence AS amountPence,
              CAST(SUM(le.amount_pence) OVER (ORDER BY le.entry_date, le.id) AS INTEGER) AS runningBalancePence,
              COALESCE(bt.bank_reference, '') AS bankReference,
              le.needs_review AS needsReview,
              le.review_note AS reviewNote
       FROM ledger_entries le
       LEFT JOIN bank_transactions bt ON bt.id = le.bank_transaction_id
       WHERE le.entry_date <= ?
       ORDER BY le.entry_date, le.id`,
    )
    .all(endDate) as unknown as TransactionRow[];

  const inFyRows = rows.filter((row) => row.date >= startDate);

  const headers = [
    "Date",
    "From/To",
    "Description",
    "Type",
    "Chapter",
    "Fund",
    "Category",
    "In",
    "Out",
    "Balance",
    "Bank reference",
    "Needs review",
    "Notes",
  ];

  const sampleRow = [SAMPLE_DATA_NOTICE, ...Array.from({ length: headers.length - 1 }, () => "")];
  const csvRows = inFyRows.map((row) => [
    row.date,
    row.counterparty,
    row.description,
    row.kind,
    row.chapterId,
    row.fund,
    row.category,
    row.amountPence > 0 ? formatPence(row.amountPence) : "",
    row.amountPence < 0 ? formatPence(Math.abs(row.amountPence)) : "",
    formatPence(row.runningBalancePence),
    row.bankReference,
    row.needsReview === 1 ? "Yes" : "",
    row.reviewNote,
  ]);

  return toCsv(headers, [sampleRow, ...csvRows]);
}

// -------------------------------------------------------------------- CSV: tab 3, Accounts Summary

export function accountsSummaryCsv(report: AccountsReport): string {
  const headers = ["Category", "Unrestricted", "Restricted", "Total"];
  const rows: (string | number)[][] = [[SAMPLE_DATA_NOTICE, "", "", ""]];

  for (const line of [...report.receipts, ...report.payments]) {
    rows.push([line.label, formatPence(line.unrestrictedPence), formatPence(line.restrictedPence), formatPence(line.totalPence)]);
  }
  rows.push([
    "Net movement in funds",
    formatPence(report.netMovement.unrestrictedPence),
    formatPence(report.netMovement.restrictedPence),
    formatPence(report.netMovement.totalPence),
  ]);
  rows.push([
    "Cash funds carried forward",
    formatPence(report.closingCash.unrestrictedPence),
    formatPence(report.closingCash.restrictedPence),
    formatPence(report.closingCash.totalPence),
  ]);

  return toCsv(headers, rows);
}

// -------------------------------------------------------------------- CSV: tab 4, Accounts Notes

export function accountsNotesCsv(db: Db, report: AccountsReport): string {
  const openItems = db
    .prepare(`SELECT ref, title, status FROM open_items WHERE status = 'open' ORDER BY ref`)
    .all() as unknown as { ref: string; title: string; status: string }[];

  const memoCount = db.prepare("SELECT COUNT(*) AS count FROM memo_entries").get() as { count: number };

  const notes: { note: string; text: string }[] = [
    {
      note: "Sample data",
      text: `${SAMPLE_DATA_NOTICE} ${SAMPLE_DATA_DETAIL}`,
    },
    {
      note: "Basis of preparation",
      text:
        `Receipts and payments account, not accruals, for the financial year 1 August ${report.startDate.slice(0, 4)} ` +
        `to 31 July ${report.endDate.slice(0, 4)} (FY${report.financialYear}). Generated directly from the ledger; ` +
        "every figure on the Formatted Accounts tab is a query, not a re-keyed number.",
    },
    {
      note: "Restricted and unrestricted funds",
      text:
        "Restricted = donations designated to another charity, plus money allocated to a named chapter (chapter " +
        "sponsorship or contributions), plus AMF pass-through — anything Raise is not free to spend as it chooses. " +
        "Unrestricted = National's own operating funds. The sample books hold no endowment fund.",
    },
    {
      note: "Liabilities are shown explicitly",
      text:
        "AMF pass-through and Designated funds are liabilities: money held for someone else, never a balance Raise " +
        "can spend. They are broken out on their own line at the foot of the Formatted Accounts tab, rather than " +
        "folded into an undifferentiated 'Restricted' figure. A liability folded into Restricted in one place and " +
        "into Payments in another would produce two different closing-cash figures; one ledger and one " +
        "liabilities line makes that impossible here.",
    },
    {
      note: "Chapter naming",
      text:
        "Chapter names are normalised through a single canonical registry (src/domain/chapters.ts): MWA and " +
        "Cambridge are the same chapter; UCL and its full-name variant are the same chapter; Workplace and " +
        "Workplaces are the same chapter.",
    },
    {
      note: "In-kind donations",
      text:
        memoCount.count === 0
          ? "No in-kind donations over £100 are recorded for this year."
          : `${memoCount.count} in-kind donation(s) over £100 are recorded as memo entries — visible in the memo_entries ` +
            "table, excluded from these cash figures as they must be under the Chapter Financing Guide.",
    },
    {
      note: "Open items outstanding",
      text:
        openItems.length === 0
          ? "No open items are outstanding."
          : `${openItems.length} open item(s) remain undecided and may affect these figures once resolved: ` +
            openItems.map((item) => `${item.ref} (${item.title})`).join("; ") + ".",
    },
    {
      note: "Last year comparatives",
      text:
        "Fixed prior-year comparatives (illustrative figures in this demo), not recomputed. They are split " +
        "Unrestricted vs Restricted only at the total level, so the 'Last " +
        "year' column here is shown as a single total-only comparative rather than a fabricated per-category split.",
    },
  ];

  return toCsv(["Note", "Text"], notes.map((entry) => [entry.note, entry.text]));
}

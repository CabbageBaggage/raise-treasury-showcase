import { createHash } from "node:crypto";
import { HeaderIndex, isBlankRow, parseCsv, type CsvRow } from "../core/csv.ts";
import { looksLikeUkDate, parseUkDate, type IsoDate } from "../core/dates.ts";
import { parsePounds, type Pence } from "../core/money.ts";

/**
 * Parser for the Co-operative Bank business "CustomOfflineTransactionSearchReport"
 * CSV export. The shape (examples/sample-coop-bank.csv is a synthetic file in it):
 *
 *   row 1   List of transactions
 *   row 2   Transactions List:
 *   row 3   headers, padded with a blank leading and two blank trailing columns
 *   rows 4+ transactions
 *   last    footer: "Date and Time: , , DD/MM/YYYY HH:MM, ... Page 1 of, 1"
 *
 * Two deliberate choices:
 *
 * 1. Columns are addressed by header name. The blank padding columns mean
 *    positional parsing works right up until the day the Co-op changes the
 *    padding, and then it silently reads the wrong field.
 *
 * 2. "Additional Info" is READ BUT DISCARDED. It holds the counterparty's sort
 *    code and account number. The finance system has no use for it — matching
 *    works on amount, date and reference — so it is never persisted.
 */

export const COOP_COLUMNS = {
  date: "Transaction date",
  account: "Account Number",
  bankReference: "Bank reference",
  paymentType: "Type of payment",
  counterparty: "Customer reference",
  amount: "Amount (GBP)",
} as const;

export type BankTransaction = {
  readonly date: IsoDate;
  readonly paymentType: string;
  /** The reference the treasurer typed, e.g. "MWA EXP 04". Often blank. */
  readonly bankReference: string;
  /** Counterparty name as the bank rendered it. */
  readonly counterparty: string;
  readonly amountPence: Pence;
  /** Stable identity for idempotent re-import. */
  readonly dedupeKey: string;
  /** 1-based line in the source file, for error messages. */
  readonly sourceLine: number;
};

export type BankImport = {
  readonly transactions: readonly BankTransaction[];
  readonly totalInPence: Pence;
  readonly totalOutPence: Pence;
  readonly netPence: Pence;
  readonly firstDate: IsoDate | undefined;
  readonly lastDate: IsoDate | undefined;
  readonly skippedRows: number;
  readonly sha256: string;
};

export function parseCoopCsv(text: string): BankImport {
  const rows = parseCsv(text);
  const headerRowIndex = rows.findIndex(
    (row) => row.some((cell) => cell.trim() === COOP_COLUMNS.date),
  );
  if (headerRowIndex === -1) {
    throw new Error(
      `Not a Co-op transaction export: no "${COOP_COLUMNS.date}" header found in the first ${rows.length} rows.`,
    );
  }

  const headers = new HeaderIndex(rows[headerRowIndex]!);
  headers.requireAll([
    COOP_COLUMNS.date,
    COOP_COLUMNS.bankReference,
    COOP_COLUMNS.paymentType,
    COOP_COLUMNS.counterparty,
    COOP_COLUMNS.amount,
  ]);

  const transactions: BankTransaction[] = [];
  const occurrences = new Map<string, number>();
  let skippedRows = 0;

  for (let index = headerRowIndex + 1; index < rows.length; index += 1) {
    const row = rows[index]!;
    const sourceLine = index + 1;

    // Junk, footer and padding rows: anything whose date cell is not a date.
    if (isBlankRow(row) || !looksLikeUkDate(headers.optional(row, COOP_COLUMNS.date))) {
      skippedRows += 1;
      continue;
    }

    transactions.push(readTransaction(headers, row, sourceLine, occurrences));
  }

  if (transactions.length === 0) {
    throw new Error("Co-op export contained no transaction rows.");
  }

  const amounts = transactions.map((transaction) => transaction.amountPence);
  const dates = transactions.map((transaction) => transaction.date).sort();

  return {
    transactions,
    totalInPence: amounts.filter((amount) => amount > 0).reduce(add, 0),
    totalOutPence: amounts.filter((amount) => amount < 0).reduce(add, 0),
    netPence: amounts.reduce(add, 0),
    firstDate: dates[0],
    lastDate: dates[dates.length - 1],
    skippedRows,
    sha256: createHash("sha256").update(text).digest("hex"),
  };
}

function readTransaction(
  headers: HeaderIndex,
  row: CsvRow,
  sourceLine: number,
  occurrences: Map<string, number>,
): BankTransaction {
  const date = parseUkDate(headers.require(row, COOP_COLUMNS.date));
  const rawAmount = headers.require(row, COOP_COLUMNS.amount);

  let amountPence: Pence;
  try {
    amountPence = parsePounds(rawAmount);
  } catch {
    throw new Error(`Line ${sourceLine}: cannot read amount ${JSON.stringify(rawAmount)}`);
  }

  const paymentType = headers.require(row, COOP_COLUMNS.paymentType);
  const bankReference = headers.require(row, COOP_COLUMNS.bankReference);
  const counterparty = headers.require(row, COOP_COLUMNS.counterparty);

  // Identity is the content of the row, plus an occurrence counter so that two
  // genuinely identical rows in one statement both survive, while re-importing
  // an overlapping date range does not duplicate anything.
  const base = [date, amountPence, paymentType, bankReference, counterparty].join("|");
  const occurrence = occurrences.get(base) ?? 0;
  occurrences.set(base, occurrence + 1);

  return {
    date,
    paymentType,
    bankReference,
    counterparty,
    amountPence,
    dedupeKey: createHash("sha256").update(`${base}|${occurrence}`).digest("hex").slice(0, 32),
    sourceLine,
  };
}

function add(total: number, value: number): number {
  return total + value;
}

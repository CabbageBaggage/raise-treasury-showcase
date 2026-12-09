import { createHash } from "node:crypto";
import { HeaderIndex, isBlankRow, parseCsv, type CsvRow } from "../core/csv.ts";
import { isRealDate, type IsoDate } from "../core/dates.ts";
import { parsePounds, type Pence } from "../core/money.ts";
import { FUNDRAISERS_2026 } from "../domain/chapters.ts";

/**
 * Parser for the Stripe "Payments" report CSV (one of the three per-drive
 * Stripe reports used in the reconciliation process). The column shape
 * matches Stripe's unified payments export; examples/sample-stripe-payments.csv
 * is a synthetic file in the same shape.
 *
 * Three deliberate choices, matching src/bank/coop.ts:
 *
 * 1. Columns are addressed by header name, never position.
 *
 * 2. Amounts in THIS csv are POUNDS, not pence — unlike the donations
 *    platform, which is pence throughout. Every amount column is converted
 *    with parsePounds() at the parser boundary so nothing downstream ever
 *    sees a float.
 *
 * 3. "Customer Email", "Customer Description" and "Card ID" are READ BUT
 *    DISCARDED, the same way coop.ts drops the Co-op's "Additional Info".
 *    Donor PII (an email address is personal data) has no business living in
 *    the finance system: matching to the platform runs on paymentId /
 *    donationId / fundraiserId metadata, not on who the donor is. Those three
 *    columns are never read into a StripePayment and can never leak into a
 *    return value, a log line or an export.
 *
 * Only rows with Status == "Paid" represent money that moved. The four-check
 * reconciliation in src/reports/drive-reconciliation.ts calls this the
 * "status filter" check: every
 * row is kept (so a treasurer can see requires_payment_method / Failed rows
 * too), but `totals` and `byFundraiser` are summed over Paid rows only.
 */

export const STRIPE_PAYMENTS_COLUMNS = {
  id: "id",
  createdAt: "Created date (UTC)",
  amount: "Amount",
  amountRefunded: "Amount Refunded",
  currency: "Currency",
  fee: "Fee",
  status: "Status",
  paymentId: "paymentId (metadata)",
  donationId: "donationId (metadata)",
  fundraiserId: "fundraiserId (metadata)",
} as const;

/** The only status that represents money actually received. */
export const STRIPE_PAID_STATUS = "Paid";

export type StripePayment = {
  /** Stripe charge id ("ch_…"). Blank on rows where no charge was created. */
  readonly id: string;
  /** Full "YYYY-MM-DD HH:MM:SS" timestamp, UTC, exactly as Stripe wrote it. */
  readonly createdAt: string;
  /** Just the date part of createdAt, as an ISO date. */
  readonly date: IsoDate;
  readonly status: string;
  readonly amountPence: Pence;
  readonly amountRefundedPence: Pence;
  readonly feePence: Pence;
  /** Platform metadata: joins this charge back to a platform payment row. */
  readonly paymentId: string;
  readonly donationId: string;
  readonly fundraiserId: string;
  /** Resolved via FUNDRAISERS_2026; undefined for an unrecognised fundraiser. */
  readonly chapterId: string | undefined;
  /** 1-based line in the source file, for error messages. */
  readonly sourceLine: number;
};

export type StripeTotals = {
  readonly count: number;
  readonly grossPence: Pence;
  readonly feePence: Pence;
  readonly refundedPence: Pence;
  readonly netPence: Pence;
};

export type StripeFundraiserTotals = StripeTotals & {
  readonly chapterId: string | undefined;
};

export type StripePaymentsImport = {
  readonly payments: readonly StripePayment[];
  /** Totals over Paid rows only. */
  readonly totals: StripeTotals;
  /** Paid-row totals grouped by fundraiserId, each with its resolved chapter. */
  readonly byFundraiser: Readonly<Record<string, StripeFundraiserTotals>>;
  readonly sha256: string;
};

const FUNDRAISER_CHAPTER: ReadonlyMap<string, string> = new Map(
  FUNDRAISERS_2026.map((fundraiser) => [fundraiser.id, fundraiser.chapterId]),
);

export function parseStripePaymentsCsv(text: string): StripePaymentsImport {
  const rows = parseCsv(text);
  if (rows.length === 0) {
    throw new Error("Stripe payments export is empty: no header row found.");
  }

  const headers = new HeaderIndex(rows[0]!);
  headers.requireAll(Object.values(STRIPE_PAYMENTS_COLUMNS));

  const payments: StripePayment[] = [];
  for (let index = 1; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (isBlankRow(row)) continue;
    payments.push(readPayment(headers, row, index + 1));
  }

  if (payments.length === 0) {
    throw new Error("Stripe payments export contained no payment rows.");
  }

  return stripePaymentsImportFromPayments(
    payments,
    createHash("sha256").update(text).digest("hex"),
  );
}

/** Rebuild aggregate views from donor-free rows loaded from SQLite. */
export function stripePaymentsImportFromPayments(
  payments: readonly StripePayment[],
  sha256: string,
): StripePaymentsImport {
  const paid = payments.filter((payment) => payment.status === STRIPE_PAID_STATUS);
  const totals = sumTotals(paid);

  const paidByFundraiser = new Map<string, StripePayment[]>();
  for (const payment of paid) {
    const group = paidByFundraiser.get(payment.fundraiserId) ?? [];
    group.push(payment);
    paidByFundraiser.set(payment.fundraiserId, group);
  }

  const byFundraiser: Record<string, StripeFundraiserTotals> = {};
  for (const [fundraiserId, group] of paidByFundraiser) {
    byFundraiser[fundraiserId] = {
      ...sumTotals(group),
      chapterId: FUNDRAISER_CHAPTER.get(fundraiserId),
    };
  }

  return {
    payments,
    totals,
    byFundraiser,
    sha256,
  };
}

function readPayment(headers: HeaderIndex, row: CsvRow, sourceLine: number): StripePayment {
  const currency = headers.require(row, STRIPE_PAYMENTS_COLUMNS.currency);
  if (currency.toLowerCase() !== "gbp") {
    throw new Error(
      `Line ${sourceLine}: payment currency is ${JSON.stringify(currency)}, not GBP. ` +
        "RAISE is GBP-only -- a silent non-GBP row would corrupt the books.",
    );
  }

  const createdAt = headers.require(row, STRIPE_PAYMENTS_COLUMNS.createdAt);
  const date = createdAt.slice(0, 10);
  if (!isRealDate(date)) {
    throw new Error(`Line ${sourceLine}: cannot read a date from ${JSON.stringify(createdAt)}`);
  }

  let amountPence: Pence;
  let feePence: Pence;
  let amountRefundedPence: Pence;
  try {
    amountPence = parsePounds(headers.require(row, STRIPE_PAYMENTS_COLUMNS.amount));
    feePence = parseOptionalPounds(headers.require(row, STRIPE_PAYMENTS_COLUMNS.fee));
    amountRefundedPence = parseOptionalPounds(headers.require(row, STRIPE_PAYMENTS_COLUMNS.amountRefunded));
  } catch {
    throw new Error(`Line ${sourceLine}: cannot read an amount on this row`);
  }

  const fundraiserId = headers.require(row, STRIPE_PAYMENTS_COLUMNS.fundraiserId);

  return {
    id: headers.require(row, STRIPE_PAYMENTS_COLUMNS.id),
    createdAt,
    date,
    status: headers.require(row, STRIPE_PAYMENTS_COLUMNS.status),
    amountPence,
    amountRefundedPence,
    feePence,
    paymentId: headers.require(row, STRIPE_PAYMENTS_COLUMNS.paymentId),
    donationId: headers.require(row, STRIPE_PAYMENTS_COLUMNS.donationId),
    fundraiserId,
    chapterId: FUNDRAISER_CHAPTER.get(fundraiserId),
    sourceLine,
  };
}

/** Stripe leaves Fee and Amount Refunded blank rather than "0.00" on rows with no charge. */
function parseOptionalPounds(text: string): Pence {
  return text.trim() === "" ? 0 : parsePounds(text);
}

function sumTotals(payments: readonly StripePayment[]): StripeTotals {
  const grossPence = payments.reduce((total, payment) => total + payment.amountPence, 0);
  const feePence = payments.reduce((total, payment) => total + payment.feePence, 0);
  const refundedPence = payments.reduce((total, payment) => total + payment.amountRefundedPence, 0);
  return {
    count: payments.length,
    grossPence,
    feePence,
    refundedPence,
    netPence: grossPence - feePence - refundedPence,
  };
}

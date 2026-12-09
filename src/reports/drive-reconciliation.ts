import type { Db } from "../db/index.ts";
import type { IsoDate } from "../core/dates.ts";
import type { Pence } from "../core/money.ts";
import { formatPence } from "../core/money.ts";
import { STRIPE_PAID_STATUS, type StripePaymentsImport, type StripeTotals } from "../stripe/payments.ts";
import { loadPlatformDonations } from "../platform/import.ts";
import type { PlatformDonation } from "../platform/donations.ts";

/**
 * The per-drive reconciliation, reproducing as code (not a spreadsheet
 * formula keyed to one cell) the four end-of-year checks: self-check,
 * cross-check, status filter, balance tie.
 *
 * Three checks run from the Stripe Payments CSV plus the reconstructed ledger.
 * The fourth uses donor-free fields from the platform pseudonymous exports.
 * Until every drive export is imported it reports `cannot_run`; once present,
 * each fundraiser's donation + contribution total must also tie to Stripe.
 *
 * How the other three are grounded in actual ledger rows, not assumed shapes:
 *
 * The 2026 drive's Stripe payout lands in the bank as a single row (see
 * src/reconstruction/postings.ts, 17/04/2026 in the sample books, counterparty
 * "Stripe Payments UK", £8,785.33) which the reconstruction decomposes into three ledger
 * entries tied to that one bank_transaction_id: a `donation_income` entry to
 * the AMF pass-through fund (the drive's Stripe takings, net of Stripe's
 * per-charge fees), a `contribution_income` entry to unrestricted funds, and
 * a `payment_fees` entry for Stripe's account-level fees (the dormant-period
 * carry plus the in-drive charge). Separately, an internal transfer dated the
 * same day (transfer group TRF-2026-04-17-STRIPE-FEES) tops the AMF
 * pass-through fund back up by the per-charge fees Stripe deducted, because
 * the sample books absorb that cost rather than shorting AMF. This file locates that
 * bank row from the ledger (never by hard-coding its id or amount) and sums
 * exactly those entries — which is how "ledger AMF donations 857410p" falls
 * out of "841148p donation_income + 16262p fee top-up" rather than being
 * typed in anywhere.
 */

export type ReconciliationStatus = "pass" | "fail" | "cannot_run";

export type ReconciliationCheck = {
  readonly name: string;
  readonly status: ReconciliationStatus;
  readonly detail: string;
};

export type DrivePayout = {
  readonly bankTransactionId: number;
  readonly bankAmountPence: Pence;
  readonly date: IsoDate;
  readonly counterparty: string;
};

export type DriveReconciliationResult = {
  readonly checks: readonly ReconciliationCheck[];
  readonly stripeTotals: StripeTotals;
  /** The bank row identified as this drive's Stripe payout, if exactly one was found. */
  readonly payout: DrivePayout | undefined;
  /** Ledger figures behind the cross-check, when a payout was found. */
  readonly ledger:
    | { readonly donationPence: Pence; readonly contributionPence: Pence; readonly accountFeesPence: Pence }
    | undefined;
  /** Donor-free platform attribution through the payout date, when imported. */
  readonly platform: DrivePlatformAttribution | undefined;
};

export type DrivePlatformAttribution = {
  readonly donationCount: number;
  readonly amfDonationPence: Pence;
  readonly nonAmfDonationPence: Pence;
  readonly matchFundingPence: Pence;
  readonly contributionPence: Pence;
  readonly giftAidPence: Pence;
  readonly totalRaisedExcludingGiftAidPence: Pence;
};

/** How many days after the last Paid Stripe payment to look for the payout bank row. */
const DEFAULT_PAYOUT_WINDOW_DAYS = 90;

export function reconcileDrive(
  db: Db,
  stripeImport: StripePaymentsImport,
  options?: { readonly payoutWindowDays?: number },
): DriveReconciliationResult {
  const windowDays = options?.payoutWindowDays ?? DEFAULT_PAYOUT_WINDOW_DAYS;

  const statusFilter = checkStatusFilter(db, stripeImport);
  const payout = findDrivePayout(db, stripeImport, windowDays);
  const ledger = payout === undefined ? undefined : ledgerDriveTotals(db, payout);
  const platformRows = platformRowsForDrive(db, stripeImport, payout);
  const platform = platformRows.length === 0 ? undefined : platformAttribution(platformRows);
  const crossCheck = checkCrossCheck(stripeImport, payout, ledger);
  const balanceTie = checkBalanceTie(stripeImport, payout, ledger);
  const selfCheck = checkSelfCheck(stripeImport, platformRows, platform);

  return {
    checks: [statusFilter, crossCheck, balanceTie, selfCheck],
    stripeTotals: stripeImport.totals,
    payout,
    ledger,
    platform,
  };
}

function platformRowsForDrive(
  db: Db,
  stripeImport: StripePaymentsImport,
  payout: DrivePayout | undefined,
): PlatformDonation[] {
  if (payout === undefined) return [];
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'platform_donations'").get() === undefined) return [];
  const fundraiserIds = new Set(Object.keys(stripeImport.byFundraiser));
  return loadPlatformDonations(db, { cutoff: payout.date }).filter((row) => fundraiserIds.has(row.fundraiserId));
}

function platformAttribution(rows: readonly PlatformDonation[]): DrivePlatformAttribution {
  let amfDonationPence = 0;
  let nonAmfDonationPence = 0;
  let matchFundingPence = 0;
  let contributionPence = 0;
  let giftAidPence = 0;
  for (const row of rows) {
    if (row.charity.trim().toUpperCase() === "AMF") amfDonationPence += row.donationAmount;
    else nonAmfDonationPence += row.donationAmount;
    matchFundingPence += row.matchFundingAmount;
    contributionPence += row.contributionAmount;
    giftAidPence += row.giftAidAmount;
  }
  return {
    donationCount: rows.length,
    amfDonationPence,
    nonAmfDonationPence,
    matchFundingPence,
    contributionPence,
    giftAidPence,
    totalRaisedExcludingGiftAidPence:
      amfDonationPence + nonAmfDonationPence + matchFundingPence + contributionPence,
  };
}

// ------------------------------------------------------------- status filter

/**
 * "Every Paid Stripe row maps to a known fundraiser id" — checked against the
 * `fundraisers` table (finance-system reference data, not the static
 * FUNDRAISERS_2026 constant), so a fundraiser added to the database without a
 * code change is still recognised.
 */
function checkStatusFilter(db: Db, stripeImport: StripePaymentsImport): ReconciliationCheck {
  const known = new Set(
    (db.prepare("SELECT id FROM fundraisers").all() as unknown as { id: string }[]).map((row) => row.id),
  );
  const paid = stripeImport.payments.filter((payment) => payment.status === STRIPE_PAID_STATUS);
  const unknownIds = [...new Set(paid.filter((payment) => !known.has(payment.fundraiserId)).map((payment) => payment.fundraiserId))];

  if (paid.length === 0) {
    return {
      name: "Status filter",
      status: "cannot_run",
      detail: "The Stripe import contains no Paid rows, so there is nothing to check fundraiser ids against.",
    };
  }

  return {
    name: "Status filter",
    status: unknownIds.length === 0 ? "pass" : "fail",
    detail:
      unknownIds.length === 0
        ? `All ${paid.length} Paid Stripe rows map to one of the ${known.size} fundraiser(s) in the fundraisers table.`
        : `${unknownIds.length} unrecognised fundraiser id(s) among ${paid.length} Paid rows: ${unknownIds.join(", ")}. ` +
          "Add them to the fundraisers table (chapter + year) before trusting this drive's totals.",
  };
}

// --------------------------------------------------------------- the payout

/**
 * Locate the single bank row that received this drive's Stripe payout, by
 * finding the `donation_income` entry into the AMF pass-through fund whose
 * date falls shortly after the drive's last Paid Stripe payment — Stripe
 * payouts lag collection by some days to weeks, never precede it.
 *
 * Deliberately returns undefined (not a guess) when zero or more than one
 * bank transaction matches: an ambiguous match is worse than an honest
 * "could not identify", especially across drives that might overlap in time.
 */
function findDrivePayout(db: Db, stripeImport: StripePaymentsImport, windowDays: number): DrivePayout | undefined {
  const paidDates = stripeImport.payments
    .filter((payment) => payment.status === STRIPE_PAID_STATUS)
    .map((payment) => payment.date);
  if (paidDates.length === 0) return undefined;

  const lastPaidDate = paidDates.reduce((latest, date) => (date > latest ? date : latest));
  const windowEnd = addDays(lastPaidDate, windowDays);

  const rows = db
    .prepare(
      `SELECT DISTINCT bt.id AS bankTransactionId, bt.amount_pence AS bankAmountPence,
              bt.txn_date AS date, bt.counterparty AS counterparty
       FROM ledger_entries le
       JOIN bank_transactions bt ON bt.id = le.bank_transaction_id
       WHERE le.kind = 'external' AND le.fund = 'amf_pass_through' AND le.category = 'donation_income'
         AND le.entry_date >= ? AND le.entry_date <= ?`,
    )
    .all(lastPaidDate, windowEnd) as unknown as DrivePayout[];

  return rows.length === 1 ? rows[0] : undefined;
}

/**
 * The ledger figures behind the cross-check and balance-tie checks, all tied
 * to the one payout bank_transaction_id (so this can never accidentally pull
 * in a different drive's rows):
 *
 *   donationPence     external donation_income into amf_pass_through, tied to
 *                     the payout, PLUS any internal fee top-up dated the same
 *                     day that restores amf_pass_through to the gross donated
 *                     amount (the TRF-...-STRIPE-FEES pattern) — together this
 *                     is what AMF is actually owed from the drive.
 *   contributionPence external contribution_income into unrestricted, tied to
 *                     the payout.
 *   accountFeesPence  external payment_fees tied to the payout (Stripe's
 *                     account-level fees — the dormant-period carry plus the
 *                     in-drive charge — as distinct from the per-charge fees
 *                     already netted out of the Stripe CSV's own totals).
 */
function ledgerDriveTotals(
  db: Db,
  payout: DrivePayout,
): { donationPence: Pence; contributionPence: Pence; accountFeesPence: Pence } {
  const donation = db
    .prepare(
      `SELECT CAST(COALESCE(SUM(amount_pence), 0) AS INTEGER) AS total
       FROM ledger_entries
       WHERE kind = 'external' AND bank_transaction_id = ? AND fund = 'amf_pass_through' AND category = 'donation_income'`,
    )
    .get(payout.bankTransactionId) as { total: number };

  const feeTopUp = db
    .prepare(
      `SELECT CAST(COALESCE(SUM(amount_pence), 0) AS INTEGER) AS total
       FROM ledger_entries
       WHERE kind = 'internal' AND fund = 'amf_pass_through' AND category = 'payment_fees'
         AND amount_pence > 0 AND entry_date = ?`,
    )
    .get(payout.date) as { total: number };

  const contribution = db
    .prepare(
      `SELECT CAST(COALESCE(SUM(amount_pence), 0) AS INTEGER) AS total
       FROM ledger_entries
       WHERE kind = 'external' AND bank_transaction_id = ? AND fund = 'unrestricted' AND category = 'contribution_income'`,
    )
    .get(payout.bankTransactionId) as { total: number };

  const accountFees = db
    .prepare(
      `SELECT CAST(COALESCE(SUM(amount_pence), 0) AS INTEGER) AS total
       FROM ledger_entries
       WHERE kind = 'external' AND bank_transaction_id = ? AND category = 'payment_fees'`,
    )
    .get(payout.bankTransactionId) as { total: number };

  return {
    donationPence: donation.total + feeTopUp.total,
    contributionPence: contribution.total,
    accountFeesPence: accountFees.total,
  };
}

// ---------------------------------------------------------------- the checks

/** "Stripe gross (net of refunds) equals the drive's donation + contribution total recorded in the ledger." */
function checkCrossCheck(
  stripeImport: StripePaymentsImport,
  payout: DrivePayout | undefined,
  ledger: { donationPence: Pence; contributionPence: Pence } | undefined,
): ReconciliationCheck {
  if (payout === undefined || ledger === undefined) {
    return {
      name: "Cross-check (Stripe gross less refunds = ledger donations + contributions)",
      status: "cannot_run",
      detail: cannotFindPayoutDetail(stripeImport),
    };
  }

  const stripeGrossLessRefunds = stripeImport.totals.grossPence - stripeImport.totals.refundedPence;
  const ledgerTotal = ledger.donationPence + ledger.contributionPence;
  const passed = stripeGrossLessRefunds === ledgerTotal;

  return {
    name: "Cross-check (Stripe gross less refunds = ledger donations + contributions)",
    status: passed ? "pass" : "fail",
    detail: passed
      ? `Stripe ${formatPence(stripeGrossLessRefunds)} (gross ${formatPence(stripeImport.totals.grossPence)} less refunds ` +
        `${formatPence(stripeImport.totals.refundedPence)}) equals the ledger's ${formatPence(ledger.donationPence)} AMF ` +
        `donations plus ${formatPence(ledger.contributionPence)} contributions.`
      : `Stripe gross less refunds is ${formatPence(stripeGrossLessRefunds)}; the ledger records ${formatPence(ledgerTotal)} ` +
        `(${formatPence(ledger.donationPence)} donations + ${formatPence(ledger.contributionPence)} contributions) tied to the ` +
        `${formatPence(payout.bankAmountPence)} payout of ${payout.date} — a difference of ${formatPence(stripeGrossLessRefunds - ledgerTotal)}.`,
  };
}

/** "Stripe net + opening balance carry + in-drive account fees equals the payout that hit the bank." */
function checkBalanceTie(
  stripeImport: StripePaymentsImport,
  payout: DrivePayout | undefined,
  ledger: { accountFeesPence: Pence } | undefined,
): ReconciliationCheck {
  if (payout === undefined || ledger === undefined) {
    return {
      name: "Balance tie (Stripe net less account-level fees = bank receipt)",
      status: "cannot_run",
      detail: cannotFindPayoutDetail(stripeImport),
    };
  }

  // accountFeesPence is already negative (it is a payment out of the fund), so
  // adding it subtracts the fee from Stripe's net.
  const expectedBankAmount = stripeImport.totals.netPence + ledger.accountFeesPence;
  const passed = expectedBankAmount === payout.bankAmountPence;

  return {
    name: "Balance tie (Stripe net less account-level fees = bank receipt)",
    status: passed ? "pass" : "fail",
    detail: passed
      ? `Stripe net ${formatPence(stripeImport.totals.netPence)} less account-level fees ${formatPence(Math.abs(ledger.accountFeesPence))} ` +
        `= ${formatPence(expectedBankAmount)}, exactly the ${formatPence(payout.bankAmountPence)} received from ` +
        `${payout.counterparty} on ${payout.date}.`
      : `Expected ${formatPence(expectedBankAmount)} (Stripe net ${formatPence(stripeImport.totals.netPence)} less account-level ` +
        `fees ${formatPence(Math.abs(ledger.accountFeesPence))}) but the bank received ${formatPence(payout.bankAmountPence)} on ` +
        `${payout.date} — a difference of ${formatPence(expectedBankAmount - payout.bankAmountPence)}.`,
  };
}

/**
 * "Raised = donations + matching + contributions + non-AMF." Platform rows
 * provide that attribution. The independent control is Stripe gross for each
 * fundraiser: platform donation + contribution must match it exactly. The
 * payout date is the inclusive cutoff so later additions cannot rewrite a
 * closed drive reconciliation.
 */
function checkSelfCheck(
  stripeImport: StripePaymentsImport,
  platformRows: readonly PlatformDonation[],
  platform: DrivePlatformAttribution | undefined,
): ReconciliationCheck {
  if (platform === undefined) {
    return {
      name: "Self-check (raised = donations + matching + contributions + non-AMF)",
      status: "cannot_run",
      detail:
        "Import each fundraiser's platform pseudonymous CSV to run this check. Stripe cannot split a charge " +
        "between donations and contributions, and matching paid directly to AMF never touches the bank.",
    };
  }

  const platformByFundraiser = new Map<string, number>();
  for (const row of platformRows) {
    platformByFundraiser.set(
      row.fundraiserId,
      (platformByFundraiser.get(row.fundraiserId) ?? 0) + row.donationAmount + row.contributionAmount,
    );
  }
  const differences = Object.entries(stripeImport.byFundraiser)
    .map(([fundraiserId, totals]) => ({
      fundraiserId,
      difference: (platformByFundraiser.get(fundraiserId) ?? 0) - totals.grossPence,
      refundedPence: totals.refundedPence,
    }))
    .filter((row) => row.difference !== 0);
  const unknownPlatformFundraisers = [...platformByFundraiser.keys()].filter(
    (fundraiserId) => stripeImport.byFundraiser[fundraiserId] === undefined,
  );
  const passed = differences.length === 0 && unknownPlatformFundraisers.length === 0;
  const components = `${formatPence(platform.amfDonationPence)} AMF donations + ` +
    `${formatPence(platform.matchFundingPence)} matching + ${formatPence(platform.contributionPence)} contributions + ` +
    `${formatPence(platform.nonAmfDonationPence)} non-AMF = ${formatPence(platform.totalRaisedExcludingGiftAidPence)}`;
  return {
    name: "Self-check (raised = donations + matching + contributions + non-AMF)",
    status: passed ? "pass" : "fail",
    detail: passed
      ? `${platform.donationCount} counted platform rows reconcile to Stripe gross for every fundraiser. ${components}. ` +
        `Gift Aid is shown separately at ${formatPence(platform.giftAidPence)} and is not cash held by Raise.`
      : `Platform attribution does not match Stripe gross by fundraiser. ${components}. Differences: ${differences
          .map((row) => describeSelfCheckDifference(row))
          .concat(unknownPlatformFundraisers.map((id) => `${id} not in Stripe`))
          .join("; ")}.`,
  };
}

/**
 * A refunded charge is the one difference a treasurer should not read as a
 * books error on sight. Stripe's gross keeps the original charge, while the
 * platform may stop counting money handed back, so a fundraiser can be short by
 * exactly its refunds and still be internally consistent. The sample 2026
 * drive (examples/sample-stripe-payments.csv) has one such row: a £40.00
 * Durham charge refunded in full, the refunded non-AMF donation. Naming it here
 * points at the export's treatment of that donation rather than at the ledger.
 */
function describeSelfCheckDifference(row: {
  readonly fundraiserId: string;
  readonly difference: Pence;
  readonly refundedPence: Pence;
}): string {
  const base = `${row.fundraiserId} ${formatPence(row.difference)}`;
  if (row.refundedPence === 0 || row.difference !== -row.refundedPence) return base;
  return `${base}, exactly the ${formatPence(row.refundedPence)} refunded on this fundraiser's Stripe charges, so the ` +
    `export appears not to count the refunded donation`;
}

function cannotFindPayoutDetail(stripeImport: StripePaymentsImport): string {
  const paidCount = stripeImport.payments.filter((payment) => payment.status === STRIPE_PAID_STATUS).length;
  return (
    `Could not identify a single bank transaction as this drive's payout (looked for a donation_income entry into ` +
    `the AMF pass-through fund, dated on or shortly after the last of ${paidCount} Paid Stripe rows). Either the ` +
    "payout has not been imported and posted to the ledger yet, or more than one candidate bank row was found."
  );
}

function addDays(date: IsoDate, days: number): IsoDate {
  const millis = Date.parse(`${date}T00:00:00Z`) + days * 86_400_000;
  return new Date(millis).toISOString().slice(0, 10);
}

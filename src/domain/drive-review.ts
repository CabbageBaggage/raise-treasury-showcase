import type { Db } from "../db/index.ts";
import { loadPlatformDonationAggregates } from "../platform/import.ts";
import { reconcileDrive, type DriveReconciliationResult } from "../reports/drive-reconciliation.ts";
import { loadStripePayments } from "../stripe/import.ts";
import { formatPence } from "../core/money.ts";
import { getLedgerReviewEntry, resolveLedgerReview } from "./ledger-review.ts";

export type DriveReviewResult = {
  readonly resolved: boolean;
  readonly message: string;
  readonly reconciliation: DriveReconciliationResult | undefined;
};

/**
 * Clear the 2026 payout-attribution flag only after all four independent
 * controls pass and the platform's AMF/contribution split agrees with the
 * corresponding ledger figures. Partial imports leave it visibly blocked.
 */
export function resolveDriveReviewIfReconciled(db: Db, actor: string): DriveReviewResult {
  const stripe = loadStripePayments(db);
  if (stripe === undefined) {
    return { resolved: false, message: "Stripe Payments data has not been imported.", reconciliation: undefined };
  }

  const reconciliation = reconcileDrive(db, stripe);
  const failed = reconciliation.checks.filter((check) => check.status !== "pass");
  if (failed.length > 0 || reconciliation.platform === undefined || reconciliation.ledger === undefined || reconciliation.payout === undefined) {
    return {
      resolved: false,
      message: failed.length === 0
        ? "The drive payout or platform attribution is incomplete."
        : failed.map((check) => `${check.name}: ${check.status.replaceAll("_", " ")}`).join("; "),
      reconciliation,
    };
  }

  if (
    reconciliation.platform.amfDonationPence !== reconciliation.ledger.donationPence ||
    reconciliation.platform.contributionPence !== reconciliation.ledger.contributionPence
  ) {
    return {
      resolved: false,
      message:
        `Platform attribution does not match the ledger split: AMF ${formatPence(reconciliation.platform.amfDonationPence)} ` +
        `vs ${formatPence(reconciliation.ledger.donationPence)}; contributions ` +
        `${formatPence(reconciliation.platform.contributionPence)} vs ${formatPence(reconciliation.ledger.contributionPence)}.`,
      reconciliation,
    };
  }

  const row = db.prepare(
    `SELECT id FROM ledger_entries
      WHERE entry_date = ? AND kind = 'external' AND chapter_id = 'national'
        AND fund = 'amf_pass_through' AND category = 'donation_income'
        AND bank_transaction_id = ? AND needs_review = 1`,
  ).get(reconciliation.payout.date, reconciliation.payout.bankTransactionId) as { id: number } | undefined;
  if (row === undefined) {
    return {
      resolved: true,
      message: "All four controls pass and no open drive attribution flag remains.",
      reconciliation,
    };
  }

  const entry = getLedgerReviewEntry(db, row.id);
  if (entry === undefined) return { resolved: false, message: "The flagged ledger entry no longer exists.", reconciliation };
  const byChapter = loadPlatformDonationAggregates(db, { cutoff: reconciliation.payout.date }).byChapter;
  const breakdown = Object.entries(byChapter)
    .map(([chapterId, totals]) => `${chapterId} ${formatPence(totals.donationAmount + totals.contributionAmount)}`)
    .join(", ");
  const decisionNote =
    `The imported donor-free platform rows through ${reconciliation.payout.date} passed all four drive controls. ` +
    `They confirm ${formatPence(reconciliation.platform.amfDonationPence)} AMF donations, ` +
    `${formatPence(reconciliation.platform.contributionPence)} contributions, ` +
    `${formatPence(reconciliation.platform.matchFundingPence)} matching and ` +
    `${formatPence(reconciliation.platform.nonAmfDonationPence)} non-AMF donations. ` +
    `Donation plus contribution by chapter: ${breakdown}.`;

  resolveLedgerReview(db, {
    ledgerEntryId: entry.id,
    actor,
    decisionNote,
    chapterId: entry.chapterId,
    fund: entry.fund,
    category: entry.category,
    description: entry.description,
    ...(entry.designatedTo === undefined ? {} : { designatedTo: entry.designatedTo }),
  });
  return { resolved: true, message: decisionNote, reconciliation };
}

import type { Db } from "../db/index.ts";
import { formatPence, type Pence } from "../core/money.ts";
import { chapterName } from "../domain/chapters.ts";
import type { StripePaymentsImport } from "../stripe/payments.ts";
import { toCsv } from "./csv-writer.ts";
import { SAMPLE_DATA_NOTICE } from "./sample-notice.ts";
import { loadPlatformDonations } from "../platform/import.ts";

/**
 * Annual rows for a public "Donations Totals Summary", generated instead of
 * hand-maintained. A hand-maintained summary can silently miss a chapter's
 * row, understating the all-time total. This report's whole point is to make
 * sure every fundraiser the system knows about produces a row, so a chapter
 * can never be silently missing from the public record.
 *
 * When a pseudonymous platform export is present it is authoritative for the
 * donation, matching, contribution and Gift Aid split. Before one is imported,
 * the report falls back to Stripe/ledger figures and labels that row clearly.
 */

export type DonationsTotalsRow = {
  readonly chapterId: string;
  readonly chapterName: string;
  readonly year: number;
  readonly fundraiserId: string;
  /** AMF-designated donor amounts when platform attribution is available. */
  readonly donorsPence: Pence;
  /** Platform-allocated matching, or the ledger-recorded lower bound as fallback. */
  readonly matchedFundingPence: Pence;
  readonly giftAidKnown: boolean;
  readonly giftAidPence: Pence;
  readonly totalRaisedPence: Pence;
  readonly numberOfDonors: number;
  readonly previouslyMissingFromPublicSheet: boolean;
  readonly notes: string;
};

/**
 * Sample scenario: in the demo data, three 2026 chapter-years are treated as
 * absent from the hand-maintained summary. They are flagged so the generated
 * CSV visibly shows which rows it adds, even though — see the file header —
 * this report's own computed total for them is a lower bound.
 */
const PREVIOUSLY_MISSING: ReadonlySet<string> = new Set(["durham:2026", "edinburgh:2026", "ucl:2026"]);

export function donationsTotalsRows(db: Db, stripeImport: StripePaymentsImport | undefined): DonationsTotalsRow[] {
  const hasPlatformTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'platform_donations'").get() !== undefined;
  const fundraisers = db
    .prepare(`SELECT id, chapter_id AS chapterId, year FROM fundraisers ORDER BY year, chapter_id`)
    .all() as unknown as { id: string; chapterId: string; year: number }[];

  return fundraisers.map((fundraiser) => {
    const stripeTotals = stripeImport?.byFundraiser[fundraiser.id];
    const platformRows = hasPlatformTable ? loadPlatformDonations(db, { fundraiserId: fundraiser.id }) : [];
    const hasPlatform = platformRows.length > 0;
    const amfRows = platformRows.filter((row) => row.charity.trim().toUpperCase() === "AMF");
    const donorsPence = hasPlatform
      ? amfRows.reduce((sum, row) => sum + row.donationAmount, 0)
      : stripeTotals === undefined ? 0 : stripeTotals.grossPence - stripeTotals.refundedPence;
    const matchedFundingPence = hasPlatform
      ? platformRows.reduce((sum, row) => sum + row.matchFundingAmount, 0)
      : matchFundingForChapterYear(db, fundraiser.chapterId, fundraiser.year);
    const giftAidPence = hasPlatform ? amfRows.reduce((sum, row) => sum + row.giftAidAmount, 0) : 0;
    const key = `${fundraiser.chapterId}:${fundraiser.year}`;

    const notes: string[] = [];
    notes.push(hasPlatform
      ? `Exact platform attribution imported. Contributions retained by Raise: ${formatPence(platformRows.reduce((sum, row) => sum + row.contributionAmount, 0))}; ` +
        `non-AMF donations excluded from the AMF total: ${formatPence(platformRows.filter((row) => row.charity.trim().toUpperCase() !== "AMF").reduce((sum, row) => sum + row.donationAmount, 0))}.`
      : stripeTotals === undefined
        ? "No Stripe payments import was supplied when this row was generated — the donor figure is 0, not a real total."
        : "Donor figure is Stripe gross less refunds for this fundraiser; donations and contributions are combined " +
          "(upload the platform pseudonymous export to split them).",
    );
    if (!hasPlatform) {
      notes.push(
        "Matched funding is only what this ledger recorded for this chapter; matching that funders pay " +
          "directly to AMF never enters Raise's account, so this figure is a floor, not the true total.",
      );
      notes.push("Gift Aid is unavailable until the platform pseudonymous export is imported.");
    }
    if (PREVIOUSLY_MISSING.has(key)) {
      notes.push(
        "Sample scenario: this chapter-year is treated as absent from the hand-maintained summary; this report adds it.",
      );
    }

    return {
      chapterId: fundraiser.chapterId,
      chapterName: chapterName(fundraiser.chapterId),
      year: fundraiser.year,
      fundraiserId: fundraiser.id,
      donorsPence,
      matchedFundingPence,
      giftAidKnown: hasPlatform,
      giftAidPence,
      totalRaisedPence: donorsPence + matchedFundingPence + giftAidPence,
      numberOfDonors: hasPlatform ? platformRows.length : stripeTotals?.count ?? 0,
      previouslyMissingFromPublicSheet: PREVIOUSLY_MISSING.has(key),
      notes: notes.join(" "),
    };
  });
}

function matchFundingForChapterYear(db: Db, chapterId: string, year: number): Pence {
  const row = db
    .prepare(
      `SELECT CAST(COALESCE(SUM(amount_pence), 0) AS INTEGER) AS total
       FROM ledger_entries
       WHERE category = 'match_funding_income' AND chapter_id = ? AND fund = 'amf_pass_through'
         AND CAST(strftime('%Y', entry_date) AS INTEGER) = ?`,
    )
    .get(chapterId, year) as { total: number };
  return row.total;
}

export function donationsTotalsCsv(rows: readonly DonationsTotalsRow[]): string {
  const headers = [
    "Chapter",
    "Year",
    "Amount Raised for AMF by donors",
    "Matched Funding",
    "Gift Aid",
    "Total Raised for AMF",
    "Number of donors",
    "Missing in illustrative scenario",
    "Notes",
  ];
  const csvRows = rows.map((row) => [
    row.chapterName,
    row.year,
    formatPence(row.donorsPence),
    formatPence(row.matchedFundingPence),
    row.giftAidKnown ? formatPence(row.giftAidPence) : "Not available",
    formatPence(row.totalRaisedPence),
    row.numberOfDonors,
    row.previouslyMissingFromPublicSheet ? "Yes" : "",
    row.notes,
  ]);
  csvRows.unshift([SAMPLE_DATA_NOTICE, ...Array.from({ length: headers.length - 1 }, () => "")]);
  return toCsv(headers, csvRows);
}

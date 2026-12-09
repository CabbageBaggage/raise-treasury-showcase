import type { IsoDate } from "../core/dates.ts";
import type { PostingSpec } from "./postings.ts";

/**
 * Internal transfers: notional money moving between chapters and funds with no
 * bank leg. Every group must net to zero, which the importer enforces.
 *
 * SYNTHETIC DATA: amounts, dates and scenarios are invented for the public
 * showcase. Most entries stand for rows transcribed from a sample hand-kept
 * ledger's Transfers tab; the later groups are illustrative review treatments and name
 * the kind of evidence they would rely on in `source`. Every group remains
 * balanced and creates no bank movement.
 */

export type InternalTransfer = {
  readonly group: string;
  readonly date: IsoDate;
  readonly description: string;
  readonly postings: readonly PostingSpec[];
  readonly source?: string;
};

export const INTERNAL_TRANSFERS: readonly InternalTransfer[] = [
  {
    group: "TRF-2025-09-30-CHAPTER-FUNDING",
    date: "2025-09-30",
    description: "FY25/26 budget: national funding awards to chapters (sample)",
    postings: [
      { chapterId: "national", fund: "unrestricted", amountPence: -72_000, category: "budget_allocation", description: "National funding awarded to chapters for FY25/26" },
      { chapterId: "durham", fund: "chapter_restricted", amountPence: 20_000, category: "budget_allocation", description: "FY25/26 national funding award" },
      { chapterId: "edinburgh", fund: "chapter_restricted", amountPence: 24_000, category: "budget_allocation", description: "FY25/26 national funding award" },
      { chapterId: "ucl", fund: "chapter_restricted", amountPence: 20_000, category: "budget_allocation", description: "FY25/26 national funding award" },
      {
        chapterId: "alumni",
        fund: "chapter_restricted",
        amountPence: 8_000,
        category: "budget_allocation",
        description: "FY25/26 national funding award",
      },
    ],
  },

  {
    group: "TRF-2026-08-19-ALUMNI-RETURN",
    date: "2026-08-19",
    description: "Unused FY2025/26 Alumni award returned to National unrestricted funds",
    source: "treasurer-approved-treatment",
    postings: [
      {
        chapterId: "alumni",
        fund: "chapter_restricted",
        amountPence: -8_000,
        category: "budget_allocation",
        description: "Unused Alumni award reversed (sample scenario: award not drawn in FY2025/26)",
      },
      {
        chapterId: "national",
        fund: "unrestricted",
        amountPence: 8_000,
        category: "budget_allocation",
        description: "Unused Alumni award returned to National unrestricted",
      },
    ],
  },

  {
    group: "TRF-2026-08-14-DURHAM-REDESIGNATION",
    date: "2026-08-14",
    description: "Sample scenario: unused Durham matching receipt redesignated to national funds on written payer consent",
    source: "donor-written-consent",
    postings: [
      {
        chapterId: "durham",
        fund: "amf_pass_through",
        amountPence: -6_500,
        category: "reclassification",
        description: "Sample scenario: unused Durham matching receipt released to national funds on written payer consent",
      },
      {
        chapterId: "national",
        fund: "unrestricted",
        amountPence: 6_500,
        category: "reclassification",
        description: "Sample scenario: unused Durham matching receipt redesignated to national funds on written payer consent",
      },
    ],
  },

  {
    group: "TRF-2026-04-17-STRIPE-FEES",
    date: "2026-04-17",
    description: "Stripe per-charge fees on the 2026 drive, absorbed by Raise so AMF is owed the full donated amount",
    postings: [
      {
        chapterId: "national",
        fund: "unrestricted",
        amountPence: -16_262,
        category: "payment_fees",
        description: "Stripe per-charge fees on the 2026 drive (£162.62), met from unrestricted funds",
      },
      {
        chapterId: "national",
        fund: "amf_pass_through",
        amountPence: 16_262,
        category: "payment_fees",
        description:
          "Sample: tops the AMF liability up to the gross donated amount of £8,574.10. The sample books pay " +
          "the full gross on 19 May 2026, so no separate £162.62 liability remains",
      },
    ],
  },

  {
    group: "TRF-2026-05-19-CAMBRIDGE-MATCH",
    date: "2026-05-19",
    description: "£3,000 Cambridge reserve contribution to 2026 AMF matching (sample scenario)",
    source: "treasurer-approved-treatment",
    postings: [
      {
        chapterId: "cambridge",
        fund: "chapter_restricted",
        amountPence: -300_000,
        category: "reclassification",
        description:
          "Cambridge reserves applied to the £3,000 AMF matching contribution (sample scenario). The unsupported legacy £3,500 line " +
          "and assumed £500 return are not reconstructed.",
      },
      {
        chapterId: "national",
        fund: "amf_pass_through",
        amountPence: 300_000,
        category: "match_funding_income",
        description: "Held for AMF: £3,000 matching contribution funded by Cambridge (sample scenario)",
      },
    ],
  },
];

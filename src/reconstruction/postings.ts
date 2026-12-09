import type { IsoDate } from "../core/dates.ts";
import type { Pence } from "../core/money.ts";
import type { Category, Fund } from "../domain/funds.ts";

/**
 * How each bank row of the sample 1 Sep 2025 – 10 Aug 2026 Co-op export
 * (examples/sample-coop-bank.csv) is posted to the ledger.
 *
 * SYNTHETIC DATA. Every amount, date and bank reference in this file is
 * invented for the public showcase; none of it is a real transaction. The
 * shape (34 rows: chapter reimbursements, sponsorship, a Stripe drive payout,
 * an AMF transfer, two same-amount pairs for the duplicate guard to flag) is
 * kept so the reconstruction exercises every code path.
 *
 * Rules are keyed on (date, amount, bank reference), which is unique across all
 * 34 rows in the export. Payee names are deliberately NOT used as keys and do
 * not appear in this file: names live in the database, which is gitignored,
 * so that this source file can be read by anyone without exposing who was
 * reimbursed for what.
 *
 * Every rule's postings must sum to the bank amount. That is checked at import
 * time, so a mis-typed decomposition fails loudly instead of quietly unbalancing
 * the books — which is precisely how a hand-kept ledger drifts from reality.
 */

export type PostingSpec = {
  readonly chapterId: string;
  readonly fund: Fund;
  readonly amountPence: Pence;
  readonly category: Category;
  readonly description: string;
  readonly designatedTo?: string;
  readonly needsReview?: boolean;
  readonly reviewNote?: string;
};

export type BankPostingRule = {
  readonly date: IsoDate;
  readonly amountPence: Pence;
  readonly bankReference: string;
  readonly postings: readonly PostingSpec[];
};

/** Most rows are a single chapter reimbursement; this keeps the table readable. */
function reimbursement(
  date: IsoDate,
  amountPence: Pence,
  bankReference: string,
  chapterId: string,
  extra: Partial<PostingSpec> = {},
): BankPostingRule {
  return {
    date,
    amountPence,
    bankReference,
    postings: [
      {
        chapterId,
        fund: "chapter_restricted",
        amountPence,
        category: "chapter_activity",
        description: "Chapter expense reimbursement",
        ...extra,
      },
    ],
  };
}

export const BANK_POSTING_RULES: readonly BankPostingRule[] = [
  reimbursement("2025-09-15", -4_650, "MWA EXP 01", "cambridge"),
  reimbursement("2025-10-03", -5_872, "MWA EXP 02", "cambridge"),
  reimbursement("2025-10-14", -890, "MWA EXP 03", "cambridge"),
  reimbursement("2025-10-20", -6_840, "MWA EXP 04", "cambridge", {
    description: "Chapter expense reimbursement (duplicate warning reviewed; valid, distinct payment)",
  }),
  reimbursement("2025-10-20", -3_310, "MWA EXP 05", "cambridge"),
  reimbursement("2025-10-21", -1_460, "MWA EXP 06", "cambridge"),
  reimbursement("2025-10-29", -2_265, "DUR EXP 01", "durham"),
  reimbursement("2025-11-04", -3_975, "MWA EXP 07", "cambridge"),

  {
    date: "2025-11-07",
    amountPence: 22_000,
    bankReference: "DURHAM SPONSOR",
    postings: [
      {
        chapterId: "durham",
        fund: "chapter_restricted",
        amountPence: 22_000,
        category: "sponsorship_income",
        description: "Sponsorship paid in to Durham chapter funds",
        needsReview: true,
        reviewNote:
          "Assumed to be sponsorship or fundraising cash banked by the chapter. Confirm the source — " +
          "if it is a repayment of national funding it belongs in unrestricted instead.",
      },
    ],
  },

  reimbursement("2025-11-10", -2_640, "DUR EXP 02", "durham"),

  {
    date: "2025-11-19",
    amountPence: -2_154,
    bankReference: "0000111122223333 CARD",
    postings: [
      { chapterId: "national", fund: "unrestricted", amountPence: -2_154, category: "technology", description: "Domain and web hosting" },
    ],
  },

  reimbursement("2025-12-05", -6_840, "MWA EXP 08", "cambridge", {
    description: "Chapter expense reimbursement (duplicate warning reviewed; valid, distinct payment)",
  }),
  reimbursement("2025-12-08", -13_720, "DUR EXP 03", "durham"),

  {
    date: "2026-01-05",
    amountPence: -275,
    bankReference: "000001",
    postings: [
      { chapterId: "national", fund: "unrestricted", amountPence: -275, category: "bank_charges", description: "Bank commission charge" },
    ],
  },
  {
    date: "2026-01-09",
    amountPence: -1_689,
    bankReference: "0000111122223333 CARD",
    postings: [
      { chapterId: "national", fund: "unrestricted", amountPence: -1_689, category: "technology", description: "Domain and web hosting" },
    ],
  },

  reimbursement("2026-01-20", -3_845, "MWA EXP 09", "cambridge"),
  reimbursement("2026-01-28", -4_430, "MWA EXP 10", "cambridge"),

  {
    date: "2026-02-03",
    amountPence: 32_500,
    bankReference: "COLLEGE SPONSOR",
    postings: [
      {
        chapterId: "cambridge",
        fund: "chapter_restricted",
        amountPence: 32_500,
        category: "sponsorship_income",
        description: "College sponsorship for the Cambridge chapter",
      },
    ],
  },

  reimbursement("2026-03-03", -5_115, "DUR EXP 04", "durham"),
  reimbursement("2026-03-03", -2_485, "MWA EXP 11", "cambridge"),
  reimbursement("2026-03-06", -6_320, "MWA EXP 12", "cambridge"),

  {
    date: "2026-03-16",
    amountPence: 6_500,
    bankReference: "DURHAM MATCH",
    postings: [
      {
        chapterId: "durham",
        fund: "amf_pass_through",
        amountPence: 6_500,
        category: "match_funding_income",
        description:
          "Restricted Durham triple-match receipt; subsequently redesignated to national funds (sample scenario)",
      },
    ],
  },

  reimbursement("2026-04-02", -2_950, "MWA EXP 13", "cambridge"),
  reimbursement("2026-04-02", -1_325, "MWA EXP 14", "cambridge", {
    description: "Chapter expense reimbursement (duplicate warning reviewed; valid, distinct payment)",
  }),

  // ------------------------------------------------------------------------
  // The 2026 donation drive payout: one bank row that a hand-kept ledger would
  // record as a single line reading "PENDING BREAKDOWN".
  //
  // Verified against the sample Stripe Payments CSV
  // (examples/sample-stripe-payments.csv, 139 Paid charges):
  //   gross                                        £8,990.00
  //   less refunded (the one non-AMF donation)       −£40.00
  //   less Stripe per-charge fees                  −£162.62
  //   = Stripe net                                 £8,787.38
  //   less £1.60 dormant-period carry and £0.45 in-drive account fees
  //   = paid out to the Co-op                      £8,785.33   <- this row
  //
  // Of the £8,950.00 charged and kept, the platform attributes £8,574.10 to
  // AMF donations and £375.90 to contributions retained by Raise.
  // ------------------------------------------------------------------------
  {
    date: "2026-04-17",
    amountPence: 878_533,
    bankReference: "JOINRAISE.ORG",
    postings: [
      {
        chapterId: "national",
        fund: "amf_pass_through",
        amountPence: 841_148,
        category: "donation_income",
        description: "2026 drive: student donations for AMF, net of Stripe per-charge fees",
        needsReview: true,
        reviewNote:
          "Total is exact. The per-chapter split (Cambridge £6,235.00, UCL £1,070.00, Durham £1,140.00, " +
          "Edinburgh £545.00 gross) needs the platform pseudonymous CSVs to separate donations from " +
          "contributions chapter by chapter.",
      },
      {
        chapterId: "national",
        fund: "unrestricted",
        amountPence: 37_590,
        category: "contribution_income",
        description: "2026 drive: contributions to Raise, kept as unrestricted income",
      },
      {
        chapterId: "national",
        fund: "unrestricted",
        amountPence: -205,
        category: "payment_fees",
        description: "Stripe account-level fees: dormant-period carry and in-drive charge",
      },
    ],
  },

  // ------------------------------------------------------------------------
  // AMF transfer: the drive's donations plus Cambridge's matching contribution.
  // ------------------------------------------------------------------------
  {
    date: "2026-05-19",
    amountPence: -1_157_410,
    bankReference: "RAISE AMF 2026",
    postings: [
      {
        chapterId: "national",
        fund: "amf_pass_through",
        amountPence: -857_410,
        category: "amf_transfer",
        description: "AMF transfer (sample): 2026 student donations (£8,574.10)",
      },
      {
        chapterId: "national",
        fund: "amf_pass_through",
        amountPence: -300_000,
        category: "amf_transfer",
        description: "AMF transfer (sample): £3,000 matching contribution funded from Cambridge chapter reserves",
      },
    ],
  },

  reimbursement("2026-05-19", -1_325, "MWA EXP 15", "cambridge", {
    description: "Chapter expense reimbursement (duplicate warning reviewed; valid, distinct payment)",
  }),

  reimbursement("2026-06-22", -22_500, "MWA EVENT HIRE", "cambridge", { description: "Chapter event costs: equipment hire" }),
  reimbursement("2026-06-22", -2_750, "MWA EXP 16", "cambridge"),
  reimbursement("2026-06-22", -2_315, "DUR EXP 05", "durham"),
  reimbursement("2026-06-22", -1_980, "DUR EXP 06", "durham"),

  reimbursement("2026-07-14", -9_200, "MWA EVENT CATERING", "cambridge", {
    description: "Chapter event costs: catering",
  }),

  // Sample scenario: two National claims approved and then left unpaid for
  // weeks, the kind of delay the 7-day SLA reminder is designed to prevent.
  {
    date: "2026-07-14",
    amountPence: -3_415,
    bankReference: "",
    postings: [
      {
        chapterId: "national",
        fund: "unrestricted",
        amountPence: -3_415,
        category: "other",
        description: "National team expense claim (claim A)",
        needsReview: true,
        reviewNote: "Confirm the expense category so it lands in the right line of the statutory accounts.",
      },
    ],
  },
  {
    date: "2026-07-14",
    amountPence: -2_968,
    bankReference: "",
    postings: [
      {
        chapterId: "national",
        fund: "unrestricted",
        amountPence: -2_968,
        category: "other",
        description: "National team expense claim (claim B)",
        needsReview: true,
        reviewNote: "Confirm the expense category so it lands in the right line of the statutory accounts.",
      },
    ],
  },
];

export function postingRuleKey(date: IsoDate, amountPence: Pence, bankReference: string): string {
  return `${date}|${amountPence}|${bankReference.trim()}`;
}

export const RULES_BY_KEY: ReadonlyMap<string, BankPostingRule> = (() => {
  const map = new Map<string, BankPostingRule>();
  for (const rule of BANK_POSTING_RULES) {
    const key = postingRuleKey(rule.date, rule.amountPence, rule.bankReference);
    if (map.has(key)) throw new Error(`Duplicate posting rule for ${key}`);
    map.set(key, rule);
  }
  return map;
})();

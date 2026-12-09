import type { Category, Fund } from "../domain/funds.ts";
import type { IsoDate } from "../core/dates.ts";
import type { Pence } from "../core/money.ts";

/**
 * The FY25/26 opening position at 1 August 2025.
 *
 * SYNTHETIC DATA: the figures below are invented for the public showcase.
 *
 * Shape of the sample: a prior-year "Accounts Summary" closing figure of
 * £14,933.04, carried into a sample 2025/26 budget (chapter £8,121.00 +
 * national £6,812.04) and then into a sample hand-kept ledger's opening
 * balances. In the scenario those three fictional documents agree exactly,
 * which makes this the anchor the reconstruction starts from. The documents
 * are not part of this repository; the figures live in this file.
 *
 * The sample also includes a competing figure of £15,083.04, £150 higher, in
 * one sample workbook. The sample assumes no August transactions, so the
 * three-document chain wins and the lone competing figure is treated as a
 * transcription error (sample open item 3). This exists to demonstrate how
 * the app records a reconciled discrepancy, not to describe real accounts.
 *
 * In the sample books, a "Misc - Pending Donation" pot is not a chapter. Its
 * £80 is a liability to another charity (the fictional "Example Partner
 * Charity") and is modelled as designated funds held by National.
 */

export const OPENING_DATE: IsoDate = "2025-08-01";

/** The anchor total. The seeded rows below must sum to exactly this. */
export const OPENING_TOTAL_PENCE: Pence = 1_493_304;

/** The retired competing figure, retained for the audit trail. */
export const OPENING_ALTERNATIVE_PENCE: Pence = 1_508_304;

export type OpeningBalance = {
  readonly chapterId: string;
  readonly fund: Fund;
  readonly amountPence: Pence;
  readonly category: Category;
  readonly description: string;
  readonly designatedTo?: string;
};

export const OPENING_BALANCES: readonly OpeningBalance[] = [
  {
    chapterId: "national",
    fund: "unrestricted",
    amountPence: 681_204,
    category: "opening_balance",
    description: "National unrestricted funds brought forward from FY24/25",
  },
  {
    chapterId: "national",
    fund: "designated",
    amountPence: 8_000,
    designatedTo: "Example Partner Charity",
    category: "opening_balance",
    description: "Donation designated to the Example Partner Charity, unpaid at year end",
  },
  { chapterId: "cambridge", fund: "chapter_restricted", amountPence: 702_318, category: "opening_balance", description: "Cambridge chapter funds brought forward" },
  { chapterId: "oxford", fund: "chapter_restricted", amountPence: 54_212, category: "opening_balance", description: "Oxford chapter funds brought forward" },
  { chapterId: "glasgow", fund: "chapter_restricted", amountPence: 21_437, category: "opening_balance", description: "Glasgow chapter funds brought forward" },
  { chapterId: "durham", fund: "chapter_restricted", amountPence: 9_861, category: "opening_balance", description: "Durham chapter funds brought forward" },
  { chapterId: "alumni", fund: "chapter_restricted", amountPence: 5_400, category: "opening_balance", description: "Alumni chapter funds brought forward" },
  { chapterId: "ucl", fund: "chapter_restricted", amountPence: 3_522, category: "opening_balance", description: "UCL chapter funds brought forward" },
  { chapterId: "warwick", fund: "chapter_restricted", amountPence: 3_250, category: "opening_balance", description: "Warwick chapter funds brought forward" },
  { chapterId: "leeds", fund: "chapter_restricted", amountPence: 2_150, category: "opening_balance", description: "Leeds chapter funds brought forward" },
  { chapterId: "workplaces", fund: "chapter_restricted", amountPence: 1_800, category: "opening_balance", description: "Workplaces chapter funds brought forward" },
  { chapterId: "sheffield", fund: "chapter_restricted", amountPence: 150, category: "opening_balance", description: "Sheffield chapter funds brought forward" },
  // Edinburgh, Bristol and LSE opened at zero and are not seeded.
];

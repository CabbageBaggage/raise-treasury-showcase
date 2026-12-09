/**
 * The fund dimension. Every ledger row carries one, alongside a chapter.
 *
 * The invariant the whole system exists to keep true:
 *
 *     unrestricted + chapter_restricted + liabilities = bank balance
 *
 * AMF pass-through is a liability, never a balance. Money sitting in it is
 * money we are holding for someone else and have not yet sent.
 */

export const FUNDS = ["unrestricted", "chapter_restricted", "amf_pass_through", "designated"] as const;

export type Fund = (typeof FUNDS)[number];

export const FUND_LABELS: Record<Fund, string> = {
  unrestricted: "Unrestricted",
  chapter_restricted: "Chapter-restricted",
  amf_pass_through: "AMF pass-through",
  designated: "Designated (other charity)",
};

/** Liability funds are owed onward; they are not spendable by RAISE. */
export const LIABILITY_FUNDS: readonly Fund[] = ["amf_pass_through", "designated"];

export function isLiability(fund: Fund): boolean {
  return LIABILITY_FUNDS.includes(fund);
}

export function isSpendable(fund: Fund): boolean {
  return !isLiability(fund);
}

export function isFund(value: string): value is Fund {
  return (FUNDS as readonly string[]).includes(value);
}

/**
 * Categories are a controlled list so that the statutory accounts can be
 * generated without re-keying. A free-text ledger lets a snack reimbursement
 * be filed as "Grant"; a fixed list prevents that.
 */
export const CATEGORIES = [
  "opening_balance",
  "donation_income",
  "match_funding_income",
  "contribution_income",
  "sponsorship_income",
  "grant_income",
  "interest_income",
  "amf_transfer",
  "other_charity_transfer",
  "chapter_activity",
  "technology",
  "insurance",
  "payment_fees",
  "bank_charges",
  "independent_examination",
  "budget_allocation",
  "reclassification",
  "other",
] as const;

export type Category = (typeof CATEGORIES)[number];

export function isCategory(value: string): value is Category {
  return (CATEGORIES as readonly string[]).includes(value);
}

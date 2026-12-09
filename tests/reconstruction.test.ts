import assert from "node:assert/strict";
import test from "node:test";
import { openMemoryDb } from "../src/db/index.ts";
import { chapterBalances, findSuspectedDuplicates, fundBalances, ledgerTotal, runIntegrityChecks } from "../src/domain/balances.ts";
import { OPENING_BALANCES, OPENING_TOTAL_PENCE } from "../src/reconstruction/opening.ts";
import { BANK_POSTING_RULES } from "../src/reconstruction/postings.ts";
import { INTERNAL_TRANSFERS } from "../src/reconstruction/transfers.ts";
import { reconstruct } from "../src/reconstruction/run.ts";

import { SAMPLE_BANK_CSV } from "./helpers/sample-books.ts";

/**
 * These figures are the Phase 1 result for the synthetic sample books in
 * examples/. They are asserted here so that a change to a posting rule, an
 * opening balance or a transfer cannot move the reported balance without
 * someone deliberately updating this file.
 */
const BANK_CSV = SAMPLE_BANK_CSV;

const EXPECTED = {
  openingPence: 1_493_304,
  bankNetPence: -347_380,
  closingPence: 1_145_924,
  bankRows: 34,
  funds: {
    unrestricted: 634_326,
    chapter_restricted: 503_598,
    amf_pass_through: 0,
    designated: 8_000,
  },
  chapters: {
    national: 642_326,
    cambridge: 343_851,
    oxford: 54_212,
    glasgow: 21_437,
    edinburgh: 24_000,
    ucl: 23_522,
    alumni: 5_400,
    warwick: 3_250,
    leeds: 2_150,
    workplaces: 1_800,
    sheffield: 150,
  },
} as const;

test("sample opening balances sum to the expected FY24/25 closing position", () => {
  const total = OPENING_BALANCES.reduce((sum, balance) => sum + balance.amountPence, 0);
  assert.equal(total, OPENING_TOTAL_PENCE);
  assert.equal(total, EXPECTED.openingPence);
});

test("every internal transfer nets to zero", () => {
  for (const transfer of INTERNAL_TRANSFERS) {
    const net = transfer.postings.reduce((sum, posting) => sum + posting.amountPence, 0);
    assert.equal(net, 0, `${transfer.group} nets to ${net}p`);
  }
});

test("every posting rule adds up to the bank amount it explains", () => {
  for (const rule of BANK_POSTING_RULES) {
    const posted = rule.postings.reduce((sum, posting) => sum + posting.amountPence, 0);
    assert.equal(posted, rule.amountPence, `${rule.date} ${rule.bankReference}`);
  }
});

test("the 2026 drive receipt decomposes to the Stripe figures", () => {
  const drive = BANK_POSTING_RULES.find((rule) => rule.bankReference === "JOINRAISE.ORG");
  assert.ok(drive, "the drive payout rule is missing");
  assert.equal(drive.amountPence, 878_533);

  const byFund = new Map<string, number>();
  for (const posting of drive.postings) {
    byFund.set(posting.fund, (byFund.get(posting.fund) ?? 0) + posting.amountPence);
  }
  // Donations net of the £162.62 of Stripe per-charge fees.
  assert.equal(byFund.get("amf_pass_through"), 841_148);
  // Contributions of £375.90 less £2.05 of account-level fees.
  assert.equal(byFund.get("unrestricted"), 37_385);

  // The fee top-up brings the AMF liability up to the gross £8,574.10, which
  // is exactly what the 19 May transfer paid for donations.
  const topUp = INTERNAL_TRANSFERS.find((transfer) => transfer.group === "TRF-2026-04-17-STRIPE-FEES");
  assert.ok(topUp);
  const topUpAmf = topUp.postings.find((posting) => posting.fund === "amf_pass_through")?.amountPence ?? 0;
  assert.equal(841_148 + topUpAmf, 857_410);

  const amfOut = BANK_POSTING_RULES.find((rule) => rule.bankReference === "RAISE AMF 2026");
  assert.ok(amfOut);
  assert.equal(amfOut.postings.find((posting) => posting.amountPence === -857_410)?.category, "amf_transfer");
});

test("the reconstruction reproduces the verified position", () => {
  const db = openMemoryDb();
  const result = reconstruct(db, BANK_CSV);

  assert.equal(result.bankRows, EXPECTED.bankRows);
  assert.equal(result.openingTotalPence, EXPECTED.openingPence);
  assert.equal(result.bankNetPence, EXPECTED.bankNetPence);
  assert.equal(result.closingTotalPence, EXPECTED.closingPence);
  assert.equal(ledgerTotal(db), EXPECTED.closingPence);

  for (const balance of fundBalances(db)) {
    const expected = EXPECTED.funds[balance.fund as keyof typeof EXPECTED.funds];
    assert.equal(balance.balancePence, expected, `fund ${balance.fund}`);
  }

  const byChapter = new Map<string, number>();
  for (const balance of chapterBalances(db)) {
    byChapter.set(balance.chapterId, (byChapter.get(balance.chapterId) ?? 0) + balance.balancePence);
  }
  for (const [chapterId, expected] of Object.entries(EXPECTED.chapters)) {
    assert.equal(byChapter.get(chapterId), expected, `chapter ${chapterId}`);
  }
  // Sample scenario: the donor authorises moving the £65 to National, leaving
  // Durham with only its own funds.
  assert.equal(byChapter.get("durham"), 23_826);
});

test("all integrity checks pass", () => {
  const db = openMemoryDb();
  reconstruct(db, BANK_CSV);
  for (const check of runIntegrityChecks(db, EXPECTED.openingPence)) {
    assert.ok(check.passed, `${check.name}: ${check.detail}`);
  }
});

test("the duplicate guard flags both same-amount pairs unaided", () => {
  const db = openMemoryDb();
  reconstruct(db, BANK_CSV);

  const duplicates = findSuspectedDuplicates(db, 60);
  assert.equal(duplicates.length, 2);
  const total = duplicates.reduce((sum, duplicate) => sum + Math.abs(duplicate.amountPence), 0);
  assert.equal(total, 8_165);

  for (const duplicate of duplicates) {
    assert.ok(duplicate.daysApart > 0, "dates must come out in chronological order");
    assert.ok(duplicate.daysApart <= 60);
  }

  // A tighter window than the gap between the payments finds nothing.
  assert.equal(findSuspectedDuplicates(db, 30).length, 0);
});

test("reconstructing twice changes nothing", () => {
  const db = openMemoryDb();
  reconstruct(db, BANK_CSV);
  const first = ledgerTotal(db);
  const entries = db.prepare("SELECT COUNT(*) AS count FROM ledger_entries").get() as { count: number };

  reconstruct(db, BANK_CSV);
  const second = db.prepare("SELECT COUNT(*) AS count FROM ledger_entries").get() as { count: number };

  assert.equal(ledgerTotal(db), first);
  assert.equal(second.count, entries.count, "re-importing must not duplicate entries");
});

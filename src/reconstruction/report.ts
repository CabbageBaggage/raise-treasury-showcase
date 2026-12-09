import type { Db } from "../db/index.ts";
import { formatUkDate } from "../core/dates.ts";
import { formatPence } from "../core/money.ts";
import { chapterName } from "../domain/chapters.ts";
import { FUND_LABELS, isLiability, type Fund } from "../domain/funds.ts";
import { getIntegerSetting, getPenceSetting } from "../domain/settings.ts";
import {
  chapterBalances,
  findSuspectedDuplicates,
  fundBalances,
  ledgerTotal,
  liabilityTotal,
  runIntegrityChecks,
  spendableTotal,
} from "../domain/balances.ts";
import { SAMPLE_DATA_DETAIL, SAMPLE_DATA_NOTICE } from "../reports/sample-notice.ts";
import { OPENING_ALTERNATIVE_PENCE, OPENING_DATE } from "./opening.ts";

/** The reconstruction report: what the books now say, and what is still unsettled. */
export function renderReconstructionReport(db: Db): string {
  const opening = getPenceSetting(db, "opening.balance_pence");
  const out: string[] = [];
  const write = (line = "") => out.push(line);

  write(SAMPLE_DATA_NOTICE);
  write(SAMPLE_DATA_DETAIL);
  write();
  write("RAISE TREASURY: PHASE 1 RECONSTRUCTION OF THE SAMPLE BOOKS");
  write("=".repeat(78));
  write();

  // ---------------------------------------------------------------- position
  const bank = db
    .prepare(
      `SELECT COUNT(*) AS count,
              CAST(COALESCE(SUM(amount_pence), 0) AS INTEGER) AS net,
              CAST(COALESCE(SUM(CASE WHEN amount_pence > 0 THEN amount_pence ELSE 0 END), 0) AS INTEGER) AS money_in,
              CAST(COALESCE(SUM(CASE WHEN amount_pence < 0 THEN amount_pence ELSE 0 END), 0) AS INTEGER) AS money_out,
              MIN(txn_date) AS first_date, MAX(txn_date) AS last_date
       FROM bank_transactions`,
    )
    .get() as {
    count: number;
    net: number;
    money_in: number;
    money_out: number;
    first_date: string | null;
    last_date: string | null;
  };

  write("CASH POSITION");
  write("-".repeat(78));
  write(`  Opening at ${formatUkDate(OPENING_DATE)}${pad(formatPence(opening), 40)}`);
  write(`  Money in   (${bank.count} bank rows)${pad(formatPence(bank.money_in), 40 - 13)}`);
  write(`  Money out${pad(formatPence(bank.money_out), 40 + 2)}`);
  write(`  Net movement${pad(formatPence(bank.net), 40 - 1)}`);
  write("  " + "-".repeat(58));
  write(`  Closing balance${pad(formatPence(opening + bank.net), 40 - 4)}`);
  if (bank.first_date !== null && bank.last_date !== null) {
    write(`  Bank data covers ${formatUkDate(bank.first_date)} to ${formatUkDate(bank.last_date)}`);
  }
  write();
  write(
    `  Sample assumption: the ${formatPence(OPENING_ALTERNATIVE_PENCE - opening)} difference from the retired workbook figure is`,
  );
  write("  treated as a transcription error, and the sample bank export is taken to have no August 2025 rows.");
  write();

  // -------------------------------------------------------------- integrity
  write("INTEGRITY CHECKS");
  write("-".repeat(78));
  const checks = runIntegrityChecks(db, opening);
  for (const check of checks) {
    write(`  ${check.passed ? "PASS" : "FAIL"}  ${check.name}`);
    write(`        ${check.detail}`);
  }
  write();

  // ------------------------------------------------------------------ funds
  write("FUNDS");
  write("-".repeat(78));
  for (const balance of fundBalances(db)) {
    const label = FUND_LABELS[balance.fund as Fund] ?? balance.fund;
    const marker = isLiability(balance.fund) ? "  (owed onward)" : "";
    write(`  ${label.padEnd(30)}${pad(formatPence(balance.balancePence), 16)}${marker}`);
  }
  write("  " + "-".repeat(44));
  write(`  ${"Spendable".padEnd(30)}${pad(formatPence(spendableTotal(db)), 16)}`);
  write(`  ${"Held for others".padEnd(30)}${pad(formatPence(liabilityTotal(db)), 16)}`);
  write(`  ${"Total (= bank)".padEnd(30)}${pad(formatPence(ledgerTotal(db)), 16)}`);
  write();

  // --------------------------------------------------------------- chapters
  write("CHAPTER BALANCES");
  write("-".repeat(78));
  const balances = chapterBalances(db);
  const chapters = [...new Set(balances.map((balance) => balance.chapterId))];
  for (const id of chapters) {
    const rows = balances.filter((balance) => balance.chapterId === id);
    const total = rows.reduce((sum, row) => sum + row.balancePence, 0);
    write(`  ${chapterName(id).padEnd(20)}${pad(formatPence(total), 16)}`);
    if (rows.length > 1) {
      for (const row of rows) {
        write(`      ${(FUND_LABELS[row.fund as Fund] ?? row.fund).padEnd(28)}${pad(formatPence(row.balancePence), 14)}`);
      }
    }
  }
  write();

  // --------------------------------------------------------------- AMF pack
  write("AMF POSITION (2026 DRIVE)");
  write("-".repeat(78));
  const amf = fundBalances(db).find((balance) => balance.fund === "amf_pass_through");
  const transferred = db
    .prepare(
      `SELECT CAST(COALESCE(SUM(-amount_pence), 0) AS INTEGER) AS total
       FROM ledger_entries WHERE category = 'amf_transfer'`,
    )
    .get() as { total: number };
  write(`  Transferred to AMF${pad(formatPence(transferred.total), 40 - 6)}`);
  write(`  Still held for AMF${pad(formatPence(amf?.balancePence ?? 0), 40 - 6)}`);
  write();
  write("  Sample scenario: matching other than Cambridge's £3,000 is paid by the matchers directly to AMF");
  write("  and never enters this account, so no receivable is carried. The balance above is sample match");
  write("  funding received into the account and not yet sent on.");
  write();

  // ------------------------------------------------------------- duplicates
  const windowDays = getIntegerSetting(db, "duplicate_guard.window_days");
  const duplicates = findSuspectedDuplicates(db, windowDays);
  write(`SUSPECTED DUPLICATE PAYMENTS (same payee and amount within ${windowDays} days)`);
  write("-".repeat(78));
  if (duplicates.length === 0) {
    write("  None.");
  } else {
    for (const duplicate of duplicates) {
      write(
        `  ${formatPence(duplicate.amountPence).padStart(12)}  ${formatUkDate(duplicate.firstDate)} and ` +
          `${formatUkDate(duplicate.secondDate)}  (${duplicate.daysApart} days apart)  ${duplicate.counterparty}`,
      );
    }
    const total = duplicates.reduce((sum, duplicate) => sum + duplicate.amountPence, 0);
    write(`  Total flagged as possible duplicates: ${formatPence(Math.abs(total))}`);
  }
  write();

  // ----------------------------------------------------------------- review
  const review = db
    .prepare(
      `SELECT l.entry_date AS date, l.amount_pence AS amount, l.chapter_id AS chapterId,
              l.description AS description, l.review_note AS note
       FROM ledger_entries l WHERE l.needs_review = 1 ORDER BY l.entry_date`,
    )
    .all() as unknown as {
    date: string;
    amount: number;
    chapterId: string;
    description: string;
    note: string;
  }[];

  write(`ENTRIES NEEDING A DECISION (${review.length})`);
  write("-".repeat(78));
  for (const entry of review) {
    write(`  ${formatUkDate(entry.date)}  ${formatPence(entry.amount).padStart(12)}  ${chapterName(entry.chapterId)}`);
    write(`      ${entry.description}`);
    for (const line of wrap(entry.note, 70)) write(`      ${line}`);
    write();
  }

  // ------------------------------------------------------------- open items
  const items = db
    .prepare(
      `SELECT ref, title, answer, status, amount_pence AS amountPence
       FROM open_items ORDER BY CAST(SUBSTR(ref, 4) AS INTEGER)`,
    )
    .all() as unknown as { ref: string; title: string; answer: string; status: string; amountPence: number | null }[];

  write("OPEN ITEMS");
  write("-".repeat(78));
  for (const item of items) {
    const amount = item.amountPence === null ? "" : `  [${formatPence(item.amountPence)}]`;
    write(`  ${item.ref}  ${item.status.toUpperCase().padEnd(9)}${item.title}${amount}`);
    for (const line of wrap(item.answer, 70)) write(`      ${line}`);
    write();
  }

  const stillOpen = items.filter((item) => item.status === "open");
  write("-".repeat(78));
  write(`${stillOpen.length} of ${items.length} open items still need you: ${stillOpen.map((item) => item.ref).join(", ")}`);

  return out.join("\n");
}

function pad(value: string, width: number): string {
  return value.padStart(Math.max(width, value.length + 1));
}

function wrap(text: string, width: number): string[] {
  if (text.trim() === "") return [];
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    if (line.length + word.length + 1 > width) {
      lines.push(line);
      line = word;
    } else {
      line = line === "" ? word : `${line} ${word}`;
    }
  }
  if (line !== "") lines.push(line);
  return lines;
}

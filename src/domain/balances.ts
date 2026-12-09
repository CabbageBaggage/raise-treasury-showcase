import type { Db } from "../db/index.ts";
import { daysBetween } from "../core/dates.ts";
import type { Pence } from "../core/money.ts";
import { isLiability, type Fund } from "./funds.ts";

/**
 * Balance queries and the integrity check.
 *
 * The identity that must always hold:
 *
 *     unrestricted + chapter_restricted + liabilities = bank balance
 *
 * If it ever fails, the ledger has drifted from the bank and no report drawn
 * from it can be trusted. It is checked after every import.
 */

export type FundBalance = { readonly fund: Fund; readonly balancePence: Pence };
export type ChapterBalance = {
  readonly chapterId: string;
  readonly fund: Fund;
  readonly balancePence: Pence;
};

export function fundBalances(db: Db): FundBalance[] {
  return db
    .prepare(
      `SELECT fund, CAST(COALESCE(SUM(amount_pence), 0) AS INTEGER) AS balancePence
       FROM ledger_entries GROUP BY fund ORDER BY fund`,
    )
    .all() as unknown as FundBalance[];
}

export function chapterBalances(db: Db): ChapterBalance[] {
  return db
    .prepare(
      `SELECT chapter_id AS chapterId, fund, CAST(COALESCE(SUM(amount_pence), 0) AS INTEGER) AS balancePence
       FROM ledger_entries
       GROUP BY chapter_id, fund
       HAVING SUM(amount_pence) <> 0
       ORDER BY chapter_id, fund`,
    )
    .all() as unknown as ChapterBalance[];
}

export function ledgerTotal(db: Db): Pence {
  const row = db
    .prepare("SELECT CAST(COALESCE(SUM(amount_pence), 0) AS INTEGER) AS total FROM ledger_entries")
    .get() as { total: number };
  return row.total;
}

export function spendableTotal(db: Db): Pence {
  return fundBalances(db)
    .filter((balance) => !isLiability(balance.fund))
    .reduce((total, balance) => total + balance.balancePence, 0);
}

export function liabilityTotal(db: Db): Pence {
  return fundBalances(db)
    .filter((balance) => isLiability(balance.fund))
    .reduce((total, balance) => total + balance.balancePence, 0);
}

/** Opening position plus every bank movement: what the account should hold. */
export function expectedBankBalance(db: Db, openingPence: Pence): Pence {
  const row = db
    .prepare("SELECT CAST(COALESCE(SUM(amount_pence), 0) AS INTEGER) AS total FROM bank_transactions")
    .get() as { total: number };
  return openingPence + row.total;
}

export type IntegrityCheck = {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
};

export function runIntegrityChecks(db: Db, openingPence: Pence): IntegrityCheck[] {
  const checks: IntegrityCheck[] = [];

  const ledger = ledgerTotal(db);
  const expected = expectedBankBalance(db, openingPence);
  checks.push({
    name: "Ledger ties to bank",
    passed: ledger === expected,
    detail:
      ledger === expected
        ? "Every fund balance together equals the opening position plus all bank movement."
        : `Ledger totals ${ledger}p but the bank implies ${expected}p — a difference of ${ledger - expected}p.`,
  });

  const unbalanced = db
    .prepare(
      `SELECT transfer_group AS grp, CAST(SUM(amount_pence) AS INTEGER) AS total
       FROM ledger_entries WHERE transfer_group IS NOT NULL
       GROUP BY transfer_group HAVING SUM(amount_pence) <> 0`,
    )
    .all() as unknown as { grp: string; total: number }[];
  checks.push({
    name: "Internal transfers net to zero",
    passed: unbalanced.length === 0,
    detail:
      unbalanced.length === 0
        ? "No internal transfer moves money into or out of existence."
        : unbalanced.map((row) => `${row.grp} is out by ${row.total}p`).join("; "),
  });

  const unmatched = db
    .prepare(
      `SELECT COUNT(*) AS count FROM bank_transactions b
       WHERE NOT EXISTS (SELECT 1 FROM ledger_entries l WHERE l.bank_transaction_id = b.id)`,
    )
    .get() as { count: number };
  checks.push({
    name: "Every bank row is posted",
    passed: unmatched.count === 0,
    detail:
      unmatched.count === 0
        ? "No bank transaction is left unexplained."
        : `${unmatched.count} bank transaction(s) have no ledger entry.`,
  });

  const mismatched = db
    .prepare(
      `SELECT b.id, b.amount_pence AS bank, CAST(SUM(l.amount_pence) AS INTEGER) AS posted
       FROM bank_transactions b JOIN ledger_entries l ON l.bank_transaction_id = b.id
       GROUP BY b.id HAVING SUM(l.amount_pence) <> b.amount_pence`,
    )
    .all() as unknown as { id: number; bank: number; posted: number }[];
  checks.push({
    name: "Postings equal their bank row",
    passed: mismatched.length === 0,
    detail:
      mismatched.length === 0
        ? "Every decomposed bank row adds back up to the amount that moved."
        : mismatched.map((row) => `bank txn ${row.id}: ${row.posted}p posted vs ${row.bank}p banked`).join("; "),
  });

  const negativeLiability = fundBalances(db).filter(
    (balance) => isLiability(balance.fund) && balance.balancePence < 0,
  );
  checks.push({
    name: "No liability fund is overdrawn",
    passed: negativeLiability.length === 0,
    detail:
      negativeLiability.length === 0
        ? "No money has been sent onward that was never received."
        : negativeLiability.map((balance) => `${balance.fund} is ${balance.balancePence}p`).join("; "),
  });

  return checks;
}

export type SuspectedDuplicate = {
  readonly counterparty: string;
  readonly amountPence: Pence;
  readonly firstDate: string;
  readonly secondDate: string;
  readonly daysApart: number;
};

/**
 * The duplicate guard, applied retrospectively to the bank export: the same
 * payee paid the same amount twice inside the window.
 */
export function findSuspectedDuplicates(db: Db, windowDays: number): SuspectedDuplicate[] {
  // The pair is ordered by id (which follows file order, and the Co-op exports
  // newest first), so the two dates are put back in chronological order here.
  const rows = db
    .prepare(
      `SELECT a.counterparty AS counterparty, a.amount_pence AS amountPence,
              MIN(a.txn_date, b.txn_date) AS firstDate,
              MAX(a.txn_date, b.txn_date) AS secondDate
       FROM bank_transactions a
       JOIN bank_transactions b
         ON a.counterparty = b.counterparty
        AND a.amount_pence = b.amount_pence
        AND a.id < b.id
       WHERE a.amount_pence < 0 AND a.counterparty <> ''
       ORDER BY firstDate`,
    )
    .all() as unknown as Omit<SuspectedDuplicate, "daysApart">[];

  return rows
    .map((row) => ({ ...row, daysApart: daysBetween(row.firstDate, row.secondDate) }))
    .filter((row) => row.daysApart <= windowDays);
}

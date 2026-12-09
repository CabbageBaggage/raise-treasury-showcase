import { readFileSync } from "node:fs";
import { importCoopCsv, allBankTransactions } from "../bank/import.ts";
import { nowIso, transact, type Db } from "../db/index.ts";
import { CHAPTERS, FUNDRAISERS_2026 } from "../domain/chapters.ts";
import { seedSettings } from "../domain/settings.ts";
import { formatPence } from "../core/money.ts";
import { OPENING_BALANCES, OPENING_DATE, OPENING_TOTAL_PENCE } from "./opening.ts";
import { OPEN_ITEMS } from "./open-items.ts";
import { postingRuleKey, RULES_BY_KEY, type PostingSpec } from "./postings.ts";
import { INTERNAL_TRANSFERS } from "./transfers.ts";
import { bootstrapHistoricalBudget } from "../domain/budget.ts";

/**
 * Phase 1: rebuild the FY25/26 ledger from the bank outwards.
 *
 * The bank is the spine. Every row in the export must be explained by a
 * posting rule, every rule's postings must add back up to the amount that
 * moved, and every internal transfer must net to zero. If any of those fail
 * the whole reconstruction is rejected rather than half-written. A ledger
 * that is quietly wrong is worse than no ledger, and a hand-kept spreadsheet
 * can drift that way without anyone noticing.
 */

export type ReconstructionResult = {
  readonly bankRows: number;
  readonly bankRowsInserted: number;
  readonly ledgerEntries: number;
  readonly openingTotalPence: number;
  readonly bankNetPence: number;
  readonly closingTotalPence: number;
};

export function reconstruct(db: Db, bankCsvPath: string): ReconstructionResult {
  const text = readFileSync(bankCsvPath, "utf8");

  return transact(db, () => {
    seedReferenceData(db);
    const imported = importCoopCsv(db, text, bankCsvPath);
    seedOpeningBalances(db);
    const posted = postBankTransactions(db);
    postInternalTransfers(db);
    bootstrapHistoricalBudget(db);

    const bankNetPence = imported.parsed.netPence;
    return {
      bankRows: imported.parsed.transactions.length,
      bankRowsInserted: imported.inserted,
      ledgerEntries: posted,
      openingTotalPence: OPENING_TOTAL_PENCE,
      bankNetPence,
      closingTotalPence: OPENING_TOTAL_PENCE + bankNetPence,
    };
  });
}

function seedReferenceData(db: Db): void {
  const chapter = db.prepare(
    `INSERT INTO chapters (id, name, aliases, status, is_national, notes)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name, aliases = excluded.aliases, notes = excluded.notes`,
  );
  for (const seed of CHAPTERS) {
    chapter.run(
      seed.id,
      seed.name,
      seed.aliases.join(", "),
      seed.status,
      seed.isNational === true ? 1 : 0,
      seed.notes ?? "",
    );
  }

  const fundraiser = db.prepare(
    `INSERT INTO fundraisers (id, chapter_id, year, internal_name, archived)
     VALUES (?, ?, 2026, ?, 0) ON CONFLICT(id) DO NOTHING`,
  );
  for (const seed of FUNDRAISERS_2026) {
    fundraiser.run(seed.id, seed.chapterId, seed.internalName);
  }

  seedSettings(db);

  const openItem = db.prepare(
    `INSERT INTO open_items (ref, title, detail, answer, status, amount_pence, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(ref) DO UPDATE SET
       title = excluded.title, detail = excluded.detail,
       answer = excluded.answer, status = excluded.status,
       amount_pence = excluded.amount_pence, updated_at = excluded.updated_at`,
  );
  const at = nowIso();
  for (const item of OPEN_ITEMS) {
    openItem.run(item.ref, item.title, item.detail, item.answer, item.status, item.amountPence ?? null, at);
  }
}

function seedOpeningBalances(db: Db): void {
  const total = OPENING_BALANCES.reduce((sum, balance) => sum + balance.amountPence, 0);
  if (total !== OPENING_TOTAL_PENCE) {
    throw new Error(
      `Opening balances sum to ${formatPence(total)} but the prior-year accounts close at ` +
        `${formatPence(OPENING_TOTAL_PENCE)}. Fix src/reconstruction/opening.ts before importing.`,
    );
  }

  const existing = db
    .prepare("SELECT COUNT(*) AS count FROM ledger_entries WHERE kind = 'opening'")
    .get() as { count: number };
  if (existing.count > 0) return;

  for (const balance of OPENING_BALANCES) {
    insertEntry(db, {
      entryDate: OPENING_DATE,
      kind: "opening",
      posting: balance,
      source: "fy2425-accounts",
    });
  }
}

function postBankTransactions(db: Db): number {
  const transactions = allBankTransactions(db);
  const usedRules = new Set<string>();
  let entries = 0;

  for (const transaction of transactions) {
    const key = postingRuleKey(transaction.txnDate, transaction.amountPence, transaction.bankReference);
    const rule = RULES_BY_KEY.get(key);

    if (rule === undefined) {
      throw new Error(
        `No posting rule for the bank row on ${transaction.txnDate} of ` +
          `${formatPence(transaction.amountPence)} (reference ${JSON.stringify(transaction.bankReference)}). ` +
          `Add one to src/reconstruction/postings.ts — every bank row must be explained.`,
      );
    }
    usedRules.add(key);

    const postedTotal = rule.postings.reduce((sum, posting) => sum + posting.amountPence, 0);
    if (postedTotal !== transaction.amountPence) {
      throw new Error(
        `Posting rule for ${transaction.txnDate} ${formatPence(transaction.amountPence)} splits into ` +
          `${formatPence(postedTotal)}. The parts must add up to the amount that left the bank.`,
      );
    }

    const alreadyPosted = db
      .prepare("SELECT COUNT(*) AS count FROM ledger_entries WHERE bank_transaction_id = ?")
      .get(transaction.id) as { count: number };
    if (alreadyPosted.count > 0) continue;

    for (const posting of rule.postings) {
      insertEntry(db, {
        entryDate: transaction.txnDate,
        kind: "external",
        posting,
        source: "coop-bank-csv",
        bankTransactionId: transaction.id,
      });
      entries += 1;
    }
  }

  const unused = [...RULES_BY_KEY.keys()].filter((key) => !usedRules.has(key));
  if (unused.length > 0) {
    throw new Error(
      `${unused.length} posting rule(s) matched no bank row: ${unused.join("; ")}. ` +
        `Either the rule is wrong or the export is missing rows.`,
    );
  }

  return entries;
}

function postInternalTransfers(db: Db): void {
  for (const transfer of INTERNAL_TRANSFERS) {
    const net = transfer.postings.reduce((sum, posting) => sum + posting.amountPence, 0);
    if (net !== 0) {
      throw new Error(
        `Internal transfer ${transfer.group} nets to ${formatPence(net)}. ` +
          `Internal transfers move money, they cannot create or destroy it.`,
      );
    }

    const existing = db
      .prepare("SELECT COUNT(*) AS count FROM ledger_entries WHERE transfer_group = ?")
      .get(transfer.group) as { count: number };
    if (existing.count > 0) continue;

    for (const posting of transfer.postings) {
      insertEntry(db, {
        entryDate: transfer.date,
        kind: "internal",
        posting,
        source: transfer.source ?? "legacy-ledger-transfers",
        transferGroup: transfer.group,
      });
    }
  }
}

function insertEntry(
  db: Db,
  options: {
    entryDate: string;
    kind: "opening" | "external" | "internal";
    posting: PostingSpec | (typeof OPENING_BALANCES)[number];
    source: string;
    bankTransactionId?: number;
    transferGroup?: string;
  },
): void {
  const posting = options.posting;
  const needsReview = "needsReview" in posting && posting.needsReview === true;
  const reviewNote = "reviewNote" in posting ? (posting.reviewNote ?? "") : "";

  db.prepare(
    `INSERT INTO ledger_entries
       (entry_date, kind, chapter_id, fund, designated_to, amount_pence, category, description,
        bank_transaction_id, transfer_group, source, needs_review, review_note, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    options.entryDate,
    options.kind,
    posting.chapterId,
    posting.fund,
    posting.designatedTo ?? null,
    posting.amountPence,
    posting.category,
    posting.description,
    options.bankTransactionId ?? null,
    options.transferGroup ?? null,
    options.source,
    needsReview ? 1 : 0,
    reviewNote,
    nowIso(),
  );
}

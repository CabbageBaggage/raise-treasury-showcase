import { basename } from "node:path";
import type { Db } from "../db/index.ts";
import { nowIso, transact } from "../db/index.ts";
import type { BankImport } from "./coop.ts";
import { parseCoopExport } from "./coop-text.ts";
import { matchToBank } from "../domain/requests.ts";

/**
 * Persist a Co-op export. Re-importing the same file, or an overlapping date
 * range, adds nothing: transactions are keyed by content.
 */

export type BankImportResult = {
  readonly importId: number;
  readonly parsed: BankImport;
  readonly inserted: number;
  readonly alreadyPresent: number;
  readonly beforeOpening: number;
  readonly fileAlreadyImported: boolean;
};

export function importCoopCsv(db: Db, text: string, filename: string): BankImportResult {
  const parsed = parseCoopExport(text);
  return transact(db, () => {

    const existing = db
      .prepare("SELECT id FROM imports WHERE kind = 'coop-bank' AND sha256 = ?")
      .get(parsed.sha256) as { id?: number } | undefined;

    const importId =
      existing?.id ??
      Number(
        db
          .prepare(
            `INSERT INTO imports (kind, filename, sha256, imported_at, row_count, notes)
             VALUES ('coop-bank', ?, ?, ?, ?, '')`,
          )
          .run(basename(filename), parsed.sha256, nowIso(), parsed.transactions.length).lastInsertRowid,
      );

    const insert = db.prepare(
      `INSERT INTO bank_transactions
         (import_id, txn_date, payment_type, bank_reference, counterparty, amount_pence, dedupe_key, source_line)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(dedupe_key) DO NOTHING`,
    );

    const opening = db.prepare("SELECT value FROM settings WHERE key='opening.date'").get() as {value:string}|undefined;
    let beforeOpening=0;
    let inserted = 0;
    for (const transaction of parsed.transactions) {
      if (opening && transaction.date < opening.value) { beforeOpening++; continue; }
      const result = insert.run(
        importId,
        transaction.date,
        transaction.paymentType,
        transaction.bankReference,
        transaction.counterparty,
        transaction.amountPence,
        transaction.dedupeKey,
        transaction.sourceLine,
      );
      if (result.changes > 0) inserted += 1;
    }

    return {
      importId,
      parsed,
      inserted,
      alreadyPresent: parsed.transactions.length - inserted - beforeOpening,
      beforeOpening,
      fileAlreadyImported: existing?.id !== undefined,
    };
  });
}

export type StoredBankTransaction = {
  readonly id: number;
  readonly txnDate: string;
  readonly paymentType: string;
  readonly bankReference: string;
  readonly counterparty: string;
  readonly amountPence: number;
};

export function allBankTransactions(db: Db): StoredBankTransaction[] {
  return db
    .prepare(
      `SELECT id, txn_date AS txnDate, payment_type AS paymentType, bank_reference AS bankReference,
              counterparty, amount_pence AS amountPence
       FROM bank_transactions ORDER BY txn_date, id`,
    )
    .all() as unknown as StoredBankTransaction[];
}

/** Exact one-to-one matches only. Ambiguous candidates never become automatic postings. */
export function matchImportedRequests(db: Db, parsed: BankImport, actor: string): number {
  return transact(db, () => {
    const candidates: Array<{ bankId: number; requestId: number }> = [];
    const normalise = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
    const importedKeys = new Set(parsed.transactions.map(row => row.dedupeKey));
    const banks = db.prepare(`SELECT b.id, b.txn_date AS date, b.amount_pence AS amountPence,
      b.bank_reference AS bankReference, b.dedupe_key AS dedupeKey FROM bank_transactions b
      WHERE b.amount_pence < 0 AND NOT EXISTS(SELECT 1 FROM ledger_entries WHERE bank_transaction_id=b.id)`)
      .all() as unknown as Array<{id:number;date:string;amountPence:number;bankReference:string;dedupeKey:string}>;
    const importedIds = new Set(banks.filter(bank => importedKeys.has(bank.dedupeKey)).map(bank => bank.id));
    // Include existing unposted rows outside this export in ambiguity checks.
    for (const transaction of banks) {
      if (!transaction.bankReference.trim()) continue;
      const requests = db.prepare(`SELECT id, paid_reference AS reference FROM payment_requests
        WHERE status='paid' AND amount_pence=? AND paid_on=? AND bank_transaction_id IS NULL`).all(-transaction.amountPence,transaction.date) as unknown as Array<{ id: number; reference: string }>;
      for (const request of requests) if (normalise(request.reference) && normalise(request.reference)===normalise(transaction.bankReference)) candidates.push({bankId:transaction.id,requestId:request.id});
    }
    let matched=0;
    for (const candidate of candidates) {
      if (!importedIds.has(candidate.bankId)) continue;
      if(candidates.filter(c=>c.bankId===candidate.bankId).length!==1 || candidates.filter(c=>c.requestId===candidate.requestId).length!==1) continue;
      matchToBank(db,candidate.requestId,candidate.bankId,actor); matched++;
    }
    return matched;
  });
}

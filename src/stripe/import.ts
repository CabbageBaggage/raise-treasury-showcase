import type { Db } from "../db/index.ts";
import { nowIso, transact } from "../db/index.ts";
import {
  parseStripePaymentsCsv,
  stripePaymentsImportFromPayments,
  STRIPE_PAID_STATUS,
  type StripePayment,
  type StripePaymentsImport,
} from "./payments.ts";

export type StripeImportResult = {
  readonly parsed: StripePaymentsImport;
  readonly inserted: number;
  readonly alreadyPresent: number;
  readonly fileAlreadyImported: boolean;
};

/**
 * Persists only the donor-free accounting fields returned by the parser. Raw
 * email, card and customer columns never enter SQLite and are not needed after
 * this succeeds.
 */
export function importStripePaymentsCsv(db: Db, text: string, filename: string): StripeImportResult {
  const parsed = parseStripePaymentsCsv(text);
  const paid = parsed.payments.filter((payment) => payment.status === STRIPE_PAID_STATUS);
  for (const payment of paid) {
    if (payment.id.trim() === "") throw new Error(`Paid Stripe row ${payment.sourceLine} has no charge id.`);
  }

  const existingImport = db
    .prepare(`SELECT id FROM imports WHERE kind = 'stripe-payments' AND sha256 = ?`)
    .get(parsed.sha256) as { id: number } | undefined;
  if (existingImport !== undefined) {
    return { parsed, inserted: 0, alreadyPresent: paid.length, fileAlreadyImported: true };
  }

  return transact(db, () => {
    const importRow = db
      .prepare(
        `INSERT INTO imports (kind, filename, sha256, imported_at, row_count, notes)
         VALUES ('stripe-payments', ?, ?, ?, ?, ?)`,
      )
      .run(filename, parsed.sha256, nowIso(), paid.length, "Only donor-free accounting fields from Paid rows are retained.");
    const importId = Number(importRow.lastInsertRowid);
    const insert = db.prepare(
      `INSERT OR IGNORE INTO stripe_payments
         (id, import_id, created_at, amount_pence, fee_pence, refunded_pence, status,
          payment_id, donation_id, fundraiser_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    let inserted = 0;
    for (const payment of paid) {
      const result = insert.run(
        payment.id,
        importId,
        payment.createdAt,
        payment.amountPence,
        payment.feePence,
        payment.amountRefundedPence,
        payment.status,
        payment.paymentId,
        payment.donationId,
        payment.fundraiserId,
      );
      inserted += Number(result.changes);
    }
    return { parsed, inserted, alreadyPresent: paid.length - inserted, fileAlreadyImported: false };
  });
}

export function loadStripePayments(db: Db): StripePaymentsImport | undefined {
  const rows = db
    .prepare(
      `SELECT id, created_at AS createdAt, status, amount_pence AS amountPence,
              refunded_pence AS amountRefundedPence, fee_pence AS feePence,
              payment_id AS paymentId, donation_id AS donationId, fundraiser_id AS fundraiserId
       FROM stripe_payments ORDER BY created_at, id`,
    )
    .all() as unknown as Omit<StripePayment, "date" | "chapterId" | "sourceLine">[];
  if (rows.length === 0) return undefined;

  const payments: StripePayment[] = rows.map((row) => ({
    ...row,
    date: row.createdAt.slice(0, 10),
    chapterId: undefined,
    sourceLine: 0,
  }));
  const hashes = (db.prepare(`SELECT sha256 FROM imports WHERE kind = 'stripe-payments' ORDER BY id`).all() as { sha256: string }[])
    .map((row) => row.sha256)
    .join(":");
  return stripePaymentsImportFromPayments(payments, hashes);
}

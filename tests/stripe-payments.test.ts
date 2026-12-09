import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { parseStripePaymentsCsv } from "../src/stripe/payments.ts";
import { importStripePaymentsCsv, loadStripePayments } from "../src/stripe/import.ts";
import { openMemoryDb } from "../src/db/index.ts";

const FIXTURE_PATH = fileURLToPath(new URL("./fixtures/stripe-payments-sample.csv", import.meta.url));
const SAMPLE_EXPORT_PATH = fileURLToPath(new URL("../examples/sample-stripe-payments.csv", import.meta.url));

const CAMBRIDGE = "01HV7QK3M2N8P4R6T9W1XYZ0AB";
const DURHAM = "01HV7QK5C8D2F4G6H9J1KMN3PQ";
const EDINBURGH = "01HV7QK7R3S5T8V0W2X4Y6Z9AC";
const UCL = "01HV7QK9B1C3D5E7F9G2H4J6KM";

async function readFixture(): Promise<string> {
  return readFile(FIXTURE_PATH, "utf8");
}

test("parses every row, including non-Paid ones", async () => {
  const csv = await readFixture();
  const result = parseStripePaymentsCsv(csv);
  assert.equal(result.payments.length, 6);
  assert.deepEqual(
    result.payments.map((payment) => payment.status),
    ["Paid", "Paid", "Failed", "requires_payment_method", "Paid", "Paid"],
  );
});

test("totals count only Paid rows", async () => {
  const csv = await readFixture();
  const { totals } = parseStripePaymentsCsv(csv);
  // Paid rows: 25.00 + 10.00 + 150.00 + 20.00 = 205.00 gross.
  assert.equal(totals.count, 4);
  assert.equal(totals.grossPence, 20500);
  assert.equal(totals.feePence, 66 + 32 + 455 + 55);
  assert.equal(totals.refundedPence, 7500);
  assert.equal(totals.netPence, 20500 - (66 + 32 + 455 + 55) - 7500);
});

test("refunds subtract from net but not from gross", async () => {
  const csv = await readFixture();
  const { payments } = parseStripePaymentsCsv(csv);
  const refunded = payments.find((payment) => payment.id === "ch_fake0000000000000000005");
  assert.ok(refunded);
  assert.equal(refunded.amountPence, 15000);
  assert.equal(refunded.amountRefundedPence, 7500);
});

test("byFundraiser groups Paid totals and resolves the chapter", async () => {
  const csv = await readFixture();
  const { byFundraiser } = parseStripePaymentsCsv(csv);

  const cambridge = byFundraiser[CAMBRIDGE];
  assert.ok(cambridge);
  assert.equal(cambridge.chapterId, "cambridge");
  assert.equal(cambridge.count, 2);
  assert.equal(cambridge.grossPence, 3500);
  assert.equal(cambridge.feePence, 98);

  const durham = byFundraiser[DURHAM];
  assert.ok(durham);
  assert.equal(durham.chapterId, "durham");
  assert.equal(durham.count, 1);
  assert.equal(durham.grossPence, 15000);
  assert.equal(durham.refundedPence, 7500);
});

test("an unrecognised fundraiser id resolves to an undefined chapter, never throws", async () => {
  const csv = await readFixture();
  const { byFundraiser } = parseStripePaymentsCsv(csv);
  const unknown = byFundraiser["01UNKNOWNFUNDRAISERZZZZZZZ"];
  assert.ok(unknown);
  assert.equal(unknown.chapterId, undefined);
  assert.equal(unknown.count, 1);
  assert.equal(unknown.grossPence, 2000);
});

test("a non-Paid row with mostly-empty cells parses without throwing", async () => {
  const csv = await readFixture();
  const { payments } = parseStripePaymentsCsv(csv);
  const pending = payments.find((payment) => payment.status === "requires_payment_method");
  assert.ok(pending);
  assert.equal(pending.id, "");
  assert.equal(pending.amountPence, 500);
  assert.equal(pending.feePence, 0);
  assert.equal(pending.amountRefundedPence, 0);
});

test("a quoted field containing a comma is parsed intact", async () => {
  const csv = await readFixture();
  const { payments } = parseStripePaymentsCsv(csv);
  const row = payments.find((payment) => payment.id === "ch_fake0000000000000000002");
  assert.ok(row);
  assert.equal(row.amountPence, 1000);
});

test("createdAt keeps the full timestamp; date is just the date part", async () => {
  const csv = await readFixture();
  const { payments } = parseStripePaymentsCsv(csv);
  const row = payments.find((payment) => payment.id === "ch_fake0000000000000000001");
  assert.ok(row);
  assert.equal(row.createdAt, "2026-04-03 18:41:25");
  assert.equal(row.date, "2026-04-03");
});

test("a non-gbp row throws", async () => {
  const csv = await readFixture();
  const corrupted = csv.replace(
    "ch_fake0000000000000000001,2026-04-03 18:41:25,25.00,0.00,gbp,",
    "ch_fake0000000000000000001,2026-04-03 18:41:25,25.00,0.00,usd,",
  );
  assert.throws(() => parseStripePaymentsCsv(corrupted), /GBP/);
});

test("a renamed or missing required column throws", async () => {
  const csv = await readFixture();
  const corrupted = csv.replace("Status,Seller Message", "Payment Status,Seller Message");
  assert.throws(() => parseStripePaymentsCsv(corrupted), /Status/);
});

test("donor email never appears anywhere in the returned object", async () => {
  const csv = await readFixture();
  assert.match(csv, /donor1@example\.com/); // sanity: the fixture really does carry an email
  const result = parseStripePaymentsCsv(csv);
  const serialised = JSON.stringify(result);
  assert.doesNotMatch(serialised, /@example\.com/);
  assert.doesNotMatch(serialised, /card_fake/);
});

test("imports only Paid donor-free rows into SQLite and loads the same totals", async () => {
  const csv = await readFixture();
  const db = openMemoryDb();
  const result = importStripePaymentsCsv(db, csv, "stripe.csv");
  assert.equal(result.inserted, 4);
  assert.equal((db.prepare("SELECT COUNT(*) AS count FROM stripe_payments").get() as { count: number }).count, 4);
  const serialised = JSON.stringify(db.prepare("SELECT * FROM stripe_payments").all());
  assert.doesNotMatch(serialised, /@example\.com|card_fake/);
  assert.deepEqual(loadStripePayments(db)?.totals, result.parsed.totals);
});

test("re-importing the identical Stripe file is a no-op", async () => {
  const csv = await readFixture();
  const db = openMemoryDb();
  importStripePaymentsCsv(db, csv, "stripe.csv");
  const again = importStripePaymentsCsv(db, csv, "stripe.csv");
  assert.equal(again.fileAlreadyImported, true);
  assert.equal(again.inserted, 0);
  assert.equal(again.alreadyPresent, 4);
});

test("against the full-size sample export in examples/", async () => {
  const csv = await readFile(SAMPLE_EXPORT_PATH, "utf8");

  const result = parseStripePaymentsCsv(csv);

  assert.equal(result.totals.count, 139);
  assert.equal(result.totals.grossPence, 899000);
  assert.equal(result.totals.feePence, 16262);
  assert.equal(result.totals.refundedPence, 4000);
  assert.equal(result.totals.netPence, 878738);

  const nonPaidCounts = new Map<string, number>();
  for (const payment of result.payments) {
    if (payment.status === "Paid") continue;
    nonPaidCounts.set(payment.status, (nonPaidCounts.get(payment.status) ?? 0) + 1);
  }
  assert.equal(nonPaidCounts.get("requires_payment_method"), 7);
  assert.equal(nonPaidCounts.get("Failed"), 4);

  const expectedByFundraiser: Record<string, { gross: number; fee: number; refunded: number }> = {
    [CAMBRIDGE]: { gross: 623500, fee: 11192, refunded: 0 },
    [UCL]: { gross: 107000, fee: 2044, refunded: 0 },
    [DURHAM]: { gross: 114000, fee: 2029, refunded: 4000 },
    [EDINBURGH]: { gross: 54500, fee: 997, refunded: 0 },
  };

  for (const [fundraiserId, expected] of Object.entries(expectedByFundraiser)) {
    const actual = result.byFundraiser[fundraiserId];
    assert.ok(actual, `expected byFundraiser[${fundraiserId}] to exist`);
    assert.equal(actual.grossPence, expected.gross, `${fundraiserId} gross`);
    assert.equal(actual.feePence, expected.fee, `${fundraiserId} fee`);
    assert.equal(actual.refundedPence, expected.refunded, `${fundraiserId} refunded`);
  }

  const serialised = JSON.stringify(result);
  assert.match(csv, /donor\d+@example\.com/); // sanity: the sample really does carry emails
  assert.doesNotMatch(serialised, /@example\.com|card_synthetic/);
});

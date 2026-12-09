import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseCoopCsv } from "../src/bank/coop.ts";

const FIXTURE_PATH = fileURLToPath(new URL("./fixtures/coop-sample.csv", import.meta.url));
const SAMPLE_EXPORT_PATH = fileURLToPath(new URL("../examples/sample-coop-bank.csv", import.meta.url));

function readFixture(): string {
  return readFileSync(FIXTURE_PATH, "utf8");
}

// Minimal, valid Co-op-shaped CSV text, so error-path tests don't have to
// carry the whole fixture around.
function coopCsv(rows: string[]): string {
  const header = ",Transaction date,Account Number,Bank reference,Type of payment,Customer reference,Amount (GBP),Additional Info,,";
  return ["List of transactions,,,,,,,,,", "Transactions List:,,,,,,,,,", header, ...rows].join("\n") + "\n";
}

describe("parseCoopCsv — synthetic fixture", () => {
  test("parses the expected number of transactions", () => {
    const result = parseCoopCsv(readFixture());
    assert.equal(result.transactions.length, 9);
  });

  test("in / out / net totals are correct, in pence", () => {
    const result = parseCoopCsv(readFixture());
    assert.equal(result.totalInPence, 1_244_567);
    assert.equal(result.totalOutPence, -830_372);
    assert.equal(result.netPence, 414_195);
    assert.equal(result.totalInPence + result.totalOutPence, result.netPence);
  });

  test("first and last date span the fixture correctly", () => {
    const result = parseCoopCsv(readFixture());
    assert.equal(result.firstDate, "2025-09-12");
    assert.equal(result.lastDate, "2025-11-25");
  });

  test("the two junk header rows and the footer row are skipped and counted", () => {
    const result = parseCoopCsv(readFixture());
    // Rows 1-2 (before the header row) are never visited; only the footer
    // row after the header is a skip candidate here.
    assert.equal(result.skippedRows, 1);
  });

  test("a row with a blank Bank reference parses with bankReference === ''", () => {
    const result = parseCoopCsv(readFixture());
    const blankRef = result.transactions.find((t) => t.counterparty === "Fictional Payee B");
    assert.ok(blankRef, "expected to find the Fictional Payee B row");
    assert.equal(blankRef?.bankReference, "");
  });

  test("a row with a quoted, comma-containing Customer reference parses correctly", () => {
    const result = parseCoopCsv(readFixture());
    const commaRow = result.transactions.find((t) => t.counterparty === "Doe, Jane");
    assert.ok(commaRow, "expected to find the 'Doe, Jane' row");
    assert.equal(commaRow?.amountPence, 10_000);
  });

  test("a Commission fee row and a Purchase card row both parse as ordinary outbound transactions", () => {
    const result = parseCoopCsv(readFixture());
    const commission = result.transactions.find((t) => t.paymentType === "Commission");
    const purchase = result.transactions.find((t) => t.paymentType === "Purchase");
    assert.equal(commission?.amountPence, -250);
    assert.equal(commission?.counterparty, "FEES");
    assert.equal(purchase?.amountPence, -1_999);
    assert.equal(purchase?.counterparty, "9999 CARD*FAKE SUPPLIER");
  });

  test("PRIVACY REGRESSION: no Additional Info value ever appears in the parsed output", () => {
    // Additional Info holds the counterparty's sort code and account number.
    // The parser reads it (to know where the column boundary is) but must
    // never let it leak into anything downstream — including error messages
    // or serialised output. This is the test that stops someone "fixing" the
    // parser by quietly persisting it.
    const additionalInfoValues = [
      "11112222333344",
      "22223333444455",
      "33334444555566",
      "00000000000000",
      "45678901234567",
      "56789012345678",
      "67890123456789",
    ];
    const result = parseCoopCsv(readFixture());
    const serialised = JSON.stringify(result);
    for (const value of additionalInfoValues) {
      assert.equal(serialised.includes(value), false, `Additional Info value ${value} leaked into the parsed output`);
    }
  });

  test("the two byte-identical rows produce two transactions with different dedupeKeys", () => {
    const result = parseCoopCsv(readFixture());
    const duplicates = result.transactions.filter((t) => t.bankReference === "DUPLICATE TEST");
    assert.equal(duplicates.length, 2);
    assert.notEqual(duplicates[0]?.dedupeKey, duplicates[1]?.dedupeKey);
  });

  test("all dedupeKeys in one import are unique", () => {
    const result = parseCoopCsv(readFixture());
    const keys = result.transactions.map((t) => t.dedupeKey);
    assert.equal(new Set(keys).size, keys.length);
  });

  test("re-parsing the same text is idempotent: the same set of dedupeKeys comes out both times", () => {
    const text = readFixture();
    const first = parseCoopCsv(text).transactions.map((t) => t.dedupeKey).sort();
    const second = parseCoopCsv(text).transactions.map((t) => t.dedupeKey).sort();
    assert.deepEqual(first, second);
  });

  test("sha256 is stable for identical input text", () => {
    const text = readFixture();
    assert.equal(parseCoopCsv(text).sha256, parseCoopCsv(text).sha256);
  });
});

describe("parseCoopCsv — error paths", () => {
  test("a file with no 'Transaction date' header throws a clear error", () => {
    assert.throws(() => parseCoopCsv("A,B,C\n1,2,3\n"), /no "Transaction date" header found/);
  });

  test("a file missing a required column (other than the date) names it and lists what is present", () => {
    const header = ",Transaction date,Account Number,Type of payment,Customer reference,Amount (GBP),Additional Info,,";
    const text = [
      "List of transactions,,,,,,,,,",
      "Transactions List:,,,,,,,,,",
      header,
      ",10/08/2026,123,Standing Order,Someone,10.00,999,,",
    ].join("\n") + "\n";
    assert.throws(() => parseCoopCsv(text), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /missing expected column\(s\): Bank reference/);
      return true;
    });
  });

  test("a corrupt amount throws an error naming the source line", () => {
    const text = coopCsv([",10/08/2026,123,REF,Standing Order,Someone,notanumber,999,,"]);
    assert.throws(() => parseCoopCsv(text), /Line 4: cannot read amount "notanumber"/);
  });

  test("a file with a header but zero transaction rows throws", () => {
    assert.throws(() => parseCoopCsv(coopCsv([])), /contained no transaction rows/);
  });
});

describe("parseCoopCsv — full-year sample export (examples/)", () => {
  test("matches the totals of the synthetic sample year", () => {
    const text = readFileSync(SAMPLE_EXPORT_PATH, "utf8");
    const result = parseCoopCsv(text);

    assert.equal(result.transactions.length, 34);
    assert.equal(result.totalInPence, 939_533);
    assert.equal(result.totalOutPence, -1_286_913);
    assert.equal(result.netPence, -347_380);
    assert.equal(result.firstDate, "2025-09-15");
    assert.equal(result.lastDate, "2026-07-14");

    const keys = result.transactions.map((tx) => tx.dedupeKey);
    assert.equal(new Set(keys).size, 34);
  });
});

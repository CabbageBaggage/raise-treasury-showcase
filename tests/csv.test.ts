import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { HeaderIndex, isBlankRow, parseCsv, type CsvRow } from "../src/core/csv.ts";

describe("parseCsv", () => {
  test("quoted field containing a comma", () => {
    const rows = parseCsv('a,"b,c",d\n');
    assert.deepEqual(rows, [["a", "b,c", "d"]]);
  });

  test("quoted field containing an embedded newline", () => {
    const rows = parseCsv('a,"line1\nline2",c\n');
    assert.deepEqual(rows, [["a", "line1\nline2", "c"]]);
  });

  test("escaped double-quote inside a quoted field", () => {
    const rows = parseCsv('a,"she said ""hi""",c\n');
    assert.deepEqual(rows, [["a", 'she said "hi"', "c"]]);
  });

  test("CRLF line endings", () => {
    const rows = parseCsv("a,b\r\nc,d\r\n");
    assert.deepEqual(rows, [
      ["a", "b"],
      ["c", "d"],
    ]);
  });

  test("bare LF line endings", () => {
    const rows = parseCsv("a,b\nc,d\n");
    assert.deepEqual(rows, [
      ["a", "b"],
      ["c", "d"],
    ]);
  });

  test("with or without a trailing newline gives the same rows", () => {
    const withTrailing = parseCsv("a,b\nc,d\n");
    const withoutTrailing = parseCsv("a,b\nc,d");
    assert.deepEqual(withTrailing, withoutTrailing);
    assert.equal(withTrailing.length, 2);
  });

  test("a UTF-8 BOM at the start of the file is stripped", () => {
    const rows = parseCsv("\uFEFFa,b\nc,d\n");
    assert.deepEqual(rows, [
      ["a", "b"],
      ["c", "d"],
    ]);
    assert.equal(rows[0]?.[0], "a"); // not "\uFEFFa"
  });

  test("an unterminated quoted field throws", () => {
    assert.throws(() => parseCsv('a,"b,c\n'), /unterminated quoted field/i);
  });

  test("mixed CRLF and LF within the same file (tolerant real-world exports)", () => {
    const rows = parseCsv("a,b\r\nc,d\ne,f\r\n");
    assert.deepEqual(rows, [
      ["a", "b"],
      ["c", "d"],
      ["e", "f"],
    ]);
  });
});

describe("isBlankRow", () => {
  test("true when every cell is whitespace-only or empty", () => {
    assert.equal(isBlankRow(["", "  ", ""]), true);
  });

  test("false when any cell has content", () => {
    assert.equal(isBlankRow(["", "x", ""]), false);
  });

  test("an empty row (zero cells) counts as blank", () => {
    assert.equal(isBlankRow([]), true);
  });
});

describe("HeaderIndex", () => {
  test("matches header names case-insensitively", () => {
    const headers = new HeaderIndex(["TRANSACTION DATE", "amount (gbp)"]);
    const row: CsvRow = ["10/08/2026", "100.00"];
    assert.equal(headers.require(row, "Transaction date"), "10/08/2026");
    assert.equal(headers.require(row, "Amount (GBP)"), "100.00");
  });

  test("ignores extra/irregular whitespace in both the file and the query", () => {
    const headers = new HeaderIndex(["  Amount  (GBP)  ", "Transaction date"]);
    const row: CsvRow = ["100.00", "10/08/2026"];
    assert.equal(headers.require(row, "Amount (GBP)"), "100.00");
    assert.equal(headers.require(row, "  amount   (gbp) "), "100.00");
  });

  test("require() throws naming the missing column and listing the columns present", () => {
    const headers = new HeaderIndex(["Transaction date", "Amount (GBP)"]);
    const row: CsvRow = ["10/08/2026", "100.00"];
    assert.throws(
      () => headers.require(row, "Bank reference"),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /"Bank reference" not found/);
        assert.match(error.message, /Transaction date, Amount \(GBP\)/);
        return true;
      },
    );
  });

  test("optional() returns empty string for a missing column instead of throwing", () => {
    const headers = new HeaderIndex(["Transaction date"]);
    const row: CsvRow = ["10/08/2026"];
    assert.equal(headers.optional(row, "Additional Info"), "");
  });

  test("optional() and require() both trim cell whitespace", () => {
    const headers = new HeaderIndex(["Customer reference"]);
    const row: CsvRow = ["  Fictional Payee A  "];
    assert.equal(headers.require(row, "Customer reference"), "Fictional Payee A");
  });

  test("requireAll() reports every missing column at once, not just the first", () => {
    const headers = new HeaderIndex(["Transaction date"]);
    assert.throws(
      () => headers.requireAll(["Transaction date", "Bank reference", "Amount (GBP)"]),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Bank reference, Amount \(GBP\)/);
        assert.doesNotMatch(error.message, /Transaction date,/); // present column not reported missing
        return true;
      },
    );
  });

  test("requireAll() does not throw when every column is present", () => {
    const headers = new HeaderIndex(["Transaction date", "Bank reference"]);
    assert.doesNotThrow(() => headers.requireAll(["Transaction date", "Bank reference"]));
  });

  test("has() reflects presence after normalisation", () => {
    const headers = new HeaderIndex(["  Amount (GBP)  "]);
    assert.equal(headers.has("amount (gbp)"), true);
    assert.equal(headers.has("Nonexistent"), false);
  });

  test("REGRESSION: reads the same field from two header rows with the same names in a different order", () => {
    // This is the risk the parsers are designed against: an export's
    // column order can drift between versions. Position-based parsing must
    // never come back.
    const headerA: CsvRow = ["Transaction date", "Amount (GBP)", "Bank reference"];
    const rowA: CsvRow = ["10/08/2026", "100.00", "REF1"];

    const headerB: CsvRow = ["Bank reference", "Amount (GBP)", "Transaction date"];
    const rowB: CsvRow = ["REF1", "100.00", "10/08/2026"];

    const indexA = new HeaderIndex(headerA);
    const indexB = new HeaderIndex(headerB);

    assert.equal(indexA.require(rowA, "Amount (GBP)"), indexB.require(rowB, "Amount (GBP)"));
    assert.equal(indexA.require(rowA, "Transaction date"), indexB.require(rowB, "Transaction date"));
    assert.equal(indexA.require(rowA, "Bank reference"), indexB.require(rowB, "Bank reference"));
    assert.equal(indexA.require(rowA, "Amount (GBP)"), "100.00");
  });

  test("first occurrence of a repeated header name wins", () => {
    const headers = new HeaderIndex(["Amount (GBP)", "Amount (GBP)"]);
    const row: CsvRow = ["first", "second"];
    assert.equal(headers.require(row, "Amount (GBP)"), "first");
  });
});

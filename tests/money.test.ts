import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { assertPence, formatPence, parsePounds, sumPence } from "../src/core/money.ts";

describe("parsePounds", () => {
  test("parses plain decimals", () => {
    assert.equal(parsePounds("8204.13"), 820413);
    assert.equal(parsePounds("-11574.10"), -1157410);
  });

  test("parses a single decimal place", () => {
    assert.equal(parsePounds("-36.7"), -3670);
  });

  test("strips currency symbol and thousands separators", () => {
    assert.equal(parsePounds("£1,234.56"), 123456);
  });

  test("parses a bare zero", () => {
    assert.equal(parsePounds("0"), 0);
  });

  test("accounting-style brackets mean negative", () => {
    assert.equal(parsePounds("(4.20)"), -420);
  });

  test("tolerates surrounding whitespace", () => {
    assert.equal(parsePounds("  8204.13  "), 820413);
  });

  test("a leading + sign is accepted", () => {
    assert.equal(parsePounds("+8204.13"), 820413);
  });

  describe("the float trap", () => {
    test("parsePounds('8204.13') is exactly 820413 pence, no fuzz allowed", () => {
      const pence = parsePounds("8204.13");
      assert.equal(pence, 820413);
      assert.equal(Number.isInteger(pence), true);
    });

    test("naive float*100 is the bug this module exists to avoid", () => {
      // This is the concrete, reproducible version of the trap the module's
      // header comment warns about: multiplying a float pounds value by 100
      // does not reliably land on an integer number of pence.
      assert.notEqual(Number.isInteger(19.99 * 100), true);
      // parsePounds must get the same input exactly right regardless.
      assert.equal(parsePounds("19.99"), 1999);
    });

    test("summing many parsed amounts stays exact (no float drift)", () => {
      const amounts = Array.from({ length: 1000 }, () => "0.1").map(parsePounds);
      assert.equal(sumPence(amounts), 10_000);

      // A mix of values that are individually float-unsafe when multiplied by
      // 100 (19.99, 1.1, 0.29 all misround as floats — see probe above).
      const mixed = ["19.99", "1.1", "0.29", "2.32", "-4.15"].map(parsePounds);
      assert.equal(sumPence(mixed), 1999 + 110 + 29 + 232 - 415);
    });
  });

  describe("rejects malformed input rather than guessing", () => {
    test("empty string", () => {
      assert.throws(() => parsePounds(""), /Cannot parse empty string/);
    });

    test("non-numeric text", () => {
      assert.throws(() => parsePounds("abc"), /Cannot parse/);
    });

    test("three decimal places", () => {
      assert.throws(() => parsePounds("1.234"), /Cannot parse/);
    });

    test("two decimal points", () => {
      assert.throws(() => parsePounds("1,2.3.4"), /Cannot parse/);
    });

    test("whitespace only", () => {
      assert.throws(() => parsePounds("   "), /Cannot parse empty string/);
    });
  });
});

describe("formatPence", () => {
  test("round-trips a large negative amount with thousands separator", () => {
    assert.equal(formatPence(-1_157_410), "-£11,574.10");
  });

  test("zero", () => {
    assert.equal(formatPence(0), "£0.00");
  });

  test("sub-pound amount pads the pence", () => {
    assert.equal(formatPence(5), "£0.05");
  });

  test("large positive amount", () => {
    assert.equal(formatPence(820_413), "£8,204.13");
  });

  test("round-trips parsePounds output back to the original string shape", () => {
    assert.equal(formatPence(parsePounds("8204.13")), "£8,204.13");
    assert.equal(formatPence(parsePounds("-11574.10")), "-£11,574.10");
  });
});

describe("assertPence", () => {
  test("passes through an integer unchanged", () => {
    assert.equal(assertPence(1234, "test"), 1234);
  });

  test("throws on a non-integer, naming the context", () => {
    assert.throws(() => assertPence(10.5, "duplicate-guard total"), /duplicate-guard total.*10\.5.*not a whole number/);
  });
});

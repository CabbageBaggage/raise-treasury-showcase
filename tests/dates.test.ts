import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  daysBetween,
  financialYearEnd,
  financialYearOf,
  financialYearRangeLabel,
  financialYearStart,
  formatUkDate,
  formatUkDateTime,
  looksLikeUkDate,
  parseUkDate,
} from "../src/core/dates.ts";

describe("parseUkDate", () => {
  test("parses DD/MM/YYYY to ISO", () => {
    assert.equal(parseUkDate("10/08/2026"), "2026-08-10");
  });

  test("pads single-digit day and month", () => {
    assert.equal(parseUkDate("1/8/2026"), "2026-08-01");
    assert.equal(parseUkDate("9/1/2026"), "2026-01-09");
  });

  test("13/01/2026 is unambiguously 13 Jan — valid", () => {
    assert.equal(parseUkDate("13/01/2026"), "2026-01-13");
  });

  test("01/13/2026 is not a real month — throws rather than silently reading it as US format", () => {
    assert.throws(() => parseUkDate("01/13/2026"), /Not a real calendar date/);
  });

  test("31/02/2026 does not exist — throws", () => {
    assert.throws(() => parseUkDate("31/02/2026"), /Not a real calendar date/);
  });

  test("rejects ISO-formatted input as not DD/MM/YYYY", () => {
    assert.throws(() => parseUkDate("2026-08-10"), /Not a DD\/MM\/YYYY date/);
  });

  test("rejects garbage", () => {
    assert.throws(() => parseUkDate("not a date"), /Not a DD\/MM\/YYYY date/);
    assert.throws(() => parseUkDate(""), /Not a DD\/MM\/YYYY date/);
  });
});

describe("looksLikeUkDate", () => {
  test("true for a well-shaped date", () => {
    assert.equal(looksLikeUkDate("10/08/2026"), true);
    assert.equal(looksLikeUkDate("1/8/2026"), true);
  });

  test("false for the Co-op export's junk header rows", () => {
    assert.equal(looksLikeUkDate("List of transactions"), false);
    assert.equal(looksLikeUkDate("Date and Time: "), false);
  });

  test("false for empty string", () => {
    assert.equal(looksLikeUkDate(""), false);
  });
});

describe("financialYearOf", () => {
  test("1 Aug starts the new financial year", () => {
    assert.equal(financialYearOf("2025-08-01"), "2025/26");
  });

  test("31 Jul is the last day of the previous financial year", () => {
    assert.equal(financialYearOf("2025-07-31"), "2024/25");
  });

  test("31 Jul 2026 falls in FY2025/26", () => {
    assert.equal(financialYearOf("2026-07-31"), "2025/26");
  });
});

describe("financialYearStart / financialYearEnd", () => {
  test("round-trip through financialYearOf", () => {
    for (const fy of ["2024/25", "2025/26", "2026/27"]) {
      assert.equal(financialYearOf(financialYearStart(fy)), fy);
      assert.equal(financialYearOf(financialYearEnd(fy)), fy);
    }
  });

  test("bounds are the expected dates", () => {
    assert.equal(financialYearStart("2025/26"), "2025-08-01");
    assert.equal(financialYearEnd("2025/26"), "2026-07-31");
  });

  test("the human range makes the cut-off explicit", () => {
    assert.equal(financialYearRangeLabel("2025/26"), "1 August 2025 – 31 July 2026");
    assert.equal(financialYearRangeLabel("2026/27"), "1 August 2026 – 31 July 2027");
  });
});

describe("daysBetween", () => {
  test("across a month boundary", () => {
    assert.equal(daysBetween("2026-01-31", "2026-02-01"), 1);
  });

  test("across a leap day (2028 is a leap year)", () => {
    assert.equal(daysBetween("2028-02-28", "2028-03-01"), 2);
  });

  test("across the same non-leap February (2026)", () => {
    assert.equal(daysBetween("2026-02-28", "2026-03-01"), 1);
  });

  test("is signed: b - a", () => {
    assert.equal(daysBetween("2026-02-01", "2026-01-31"), -1);
  });

  test("used by the duplicate guard: two payments 60 days apart", () => {
    assert.equal(daysBetween("2025-10-24", "2025-12-23"), 60);
  });
});

describe("formatUkDate", () => {
  test("renders ISO back to DD/MM/YYYY", () => {
    assert.equal(formatUkDate("2026-08-10"), "10/08/2026");
  });

  test("round-trips with parseUkDate", () => {
    assert.equal(formatUkDate(parseUkDate("1/8/2026")), "01/08/2026");
  });
});

describe("formatUkDate / formatUkDateTime", () => {
  test("formats a plain stored date the way it is read aloud", () => {
    assert.equal(formatUkDate("2026-08-31"), "31/08/2026");
  });

  // Callers hold timestamps as well as dates, and this used to render the whole
  // time component into the day field: "31T16:10:12Z/08/2026".
  test("tolerates a full timestamp", () => {
    assert.equal(formatUkDate("2026-08-31T16:10:12.345Z"), "31/08/2026");
  });

  test("formatUkDateTime adds the time, and omits it when there is none", () => {
    assert.equal(formatUkDateTime("2026-08-31T16:10:12.345Z"), "31/08/2026 16:10");
    assert.equal(formatUkDateTime("2026-08-31"), "31/08/2026");
  });
});

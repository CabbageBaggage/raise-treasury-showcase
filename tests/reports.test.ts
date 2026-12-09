import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";

import { parseCsv } from "../src/core/csv.ts";
import { nowIso, openMemoryDb, type Db } from "../src/db/index.ts";
import { parseStripePaymentsCsv } from "../src/stripe/payments.ts";
import { reconcileDrive } from "../src/reports/drive-reconciliation.ts";
import { csvField, csvRow, toCsv, toCsvFromObjects, writeCsvFile, writeCsvText } from "../src/reports/csv-writer.ts";
import {
  accountsNotesCsv,
  accountsSummaryCsv,
  allTransactionsCsv,
  buildAccountsReport,
  defaultFinancialYear,
  formattedAccountsCsv,
} from "../src/reports/accounts.ts";
import { SAMPLE_DATA_NOTICE } from "../src/reports/sample-notice.ts";
import { renderReconstructionReport } from "../src/reconstruction/report.ts";
import { ejectToCsv } from "../src/reports/eject.ts";
import { reconstructedSampleDb, SAMPLE_STRIPE_CSV } from "./helpers/sample-books.ts";

const SAMPLE_STRIPE_CSV_PATH = SAMPLE_STRIPE_CSV;
const FIXTURE_STRIPE_CSV_PATH = fileURLToPath(new URL("./fixtures/stripe-payments-sample.csv", import.meta.url));

/** The synthetic sample books (examples/), reconstructed in memory. */
function openSampleBooks(): Db {
  return reconstructedSampleDb();
}

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "raise-treasury-reports-test-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ============================================================== csv-writer

describe("csvField", () => {
  test("a plain field is returned unquoted", () => {
    assert.equal(csvField("hello"), "hello");
  });

  test("a field containing a comma is quoted", () => {
    assert.equal(csvField("Smith, John"), '"Smith, John"');
  });

  test("a field containing a double quote is quoted and the quote is doubled", () => {
    assert.equal(csvField('she said "hi"'), '"she said ""hi"""');
  });

  test("a field containing a newline is quoted", () => {
    assert.equal(csvField("line1\nline2"), '"line1\nline2"');
  });

  test("a field containing a CRLF is quoted", () => {
    assert.equal(csvField("line1\r\nline2"), '"line1\r\nline2"');
  });

  test("null and undefined become an empty field, not the text 'null'/'undefined'", () => {
    assert.equal(csvField(null), "");
    assert.equal(csvField(undefined), "");
  });

  test("numbers and booleans are stringified without quoting", () => {
    assert.equal(csvField(1145924), "1145924");
    assert.equal(csvField(0), "0");
    assert.equal(csvField(true), "true");
    assert.equal(csvField(false), "false");
  });

  test("an empty string stays empty and unquoted", () => {
    assert.equal(csvField(""), "");
  });

  test("a field that is only whitespace is not quoted (no RFC 4180 reason to)", () => {
    assert.equal(csvField("  "), "  ");
  });

  test("spreadsheet formula prefixes are forced to text, including after whitespace", () => {
    assert.equal(csvField("=2+2"), "'=2+2");
    assert.equal(csvField(" +SUM(A1:A2)"), "' +SUM(A1:A2)");
    assert.equal(csvField("@danger"), "'@danger");
    assert.equal(csvField("-10"), "'-10");
    assert.equal(csvField(-10), "-10", "numeric accounting values remain numeric");
  });
});

describe("csvRow / toCsv", () => {
  test("csvRow joins fields with commas, quoting only where needed", () => {
    assert.equal(csvRow(["a", "b,c", "d"]), 'a,"b,c",d');
  });

  test("toCsv produces a header row and CRLF-terminated data rows", () => {
    const text = toCsv(["A", "B"], [["1", "2"]]);
    assert.equal(text, "A,B\r\n1,2\r\n");
  });

  test("toCsv round-trips through the CSV reader: commas, quotes and newlines survive intact", () => {
    const headers = ["Name", "Note"];
    const rows: (string | number)[][] = [
      ["Smith, John", 'He said "hello"'],
      ["Multi\nLine", "plain"],
      ["Café\r\nWindows-style", ""],
    ];
    const text = toCsv(headers, rows);
    const parsed = parseCsv(text);
    assert.deepEqual(parsed[0], headers);
    assert.deepEqual(parsed[1], ["Smith, John", 'He said "hello"']);
    assert.deepEqual(parsed[2], ["Multi\nLine", "plain"]);
    assert.deepEqual(parsed[3], ["Café\r\nWindows-style", ""]);
  });

  test("toCsvFromObjects looks up each header by name, in header order, independent of key order on the object", () => {
    const rows = [{ b: "second", a: "first" }];
    const text = toCsvFromObjects(["a", "b"], rows);
    assert.equal(text, "a,b\r\nfirst,second\r\n");
  });

  test("a pence amount that happens to look numeric is not mistaken for something needing quotes", () => {
    assert.equal(csvRow([-1_157_410, "RAISE AMF 2026"]), "-1157410,RAISE AMF 2026");
  });
});

describe("writeCsvFile / writeCsvText", () => {
  test("writes a file, creating parent directories that do not yet exist", () => {
    withTempDir((dir) => {
      const path = join(dir, "nested", "deeper", "out.csv");
      writeCsvFile(path, ["A", "B"], [["1", "hello, world"]]);
      const content = readFileSync(path, "utf8");
      assert.equal(content, 'A,B\r\n1,"hello, world"\r\n');
    });
  });

  test("writeCsvText writes pre-rendered text as-is", () => {
    withTempDir((dir) => {
      const path = join(dir, "sub", "text.csv");
      writeCsvText(path, "X,Y\r\n1,2\r\n");
      assert.equal(readFileSync(path, "utf8"), "X,Y\r\n1,2\r\n");
    });
  });
});

// ========================================================== drive reconciliation

describe("reconcileDrive — against the sample 2026 drive data (examples/)", () => {
  test("all three data-backed checks pass with the exact known figures; the self-check honestly cannot run", async () => {
    const db = openSampleBooks();
    const csv = await readFile(SAMPLE_STRIPE_CSV_PATH, "utf8");

    const stripeImport = parseStripePaymentsCsv(csv);
    const result = reconcileDrive(db, stripeImport);

    // The known-true figures of the sample drive, reproduced from data --
    // never hard-coded in the report itself, only asserted here.
    assert.equal(result.stripeTotals.grossPence, 899_000);
    assert.equal(result.stripeTotals.feePence, 16_262);
    assert.equal(result.stripeTotals.refundedPence, 4_000);
    assert.equal(result.stripeTotals.netPence, 878_738);

    assert.ok(result.payout, "expected a single payout bank transaction to be identified");
    assert.equal(result.payout?.bankAmountPence, 878_533);
    assert.equal(result.payout?.date, "2026-04-17");

    assert.ok(result.ledger, "expected ledger totals tied to the payout");
    assert.equal(result.ledger?.donationPence, 857_410);
    assert.equal(result.ledger?.contributionPence, 37_590);
    assert.equal((result.ledger?.donationPence ?? 0) + (result.ledger?.contributionPence ?? 0), 895_000);

    const byName = new Map(result.checks.map((check) => [check.name, check]));
    assert.equal(byName.get("Status filter")?.status, "pass");
    assert.equal(byName.get("Cross-check (Stripe gross less refunds = ledger donations + contributions)")?.status, "pass");
    assert.equal(byName.get("Balance tie (Stripe net less account-level fees = bank receipt)")?.status, "pass");
    assert.equal(byName.get("Self-check (raised = donations + matching + contributions + non-AMF)")?.status, "cannot_run");

    db.close();
  });
});

describe("reconcileDrive — synthetic cases (no real data needed)", () => {
  function seedFundraiser(db: Db, id: string, chapterId: string, year: number): void {
    db.prepare(
      `INSERT INTO chapters (id, name, aliases, status, is_national) VALUES (?, ?, '', 'active', 0)
       ON CONFLICT(id) DO NOTHING`,
    ).run(chapterId, chapterId);
    db.prepare(`INSERT INTO fundraisers (id, chapter_id, year, internal_name) VALUES (?, ?, ?, '')`).run(id, chapterId, year);
  }

  test("an unrecognised fundraiser id among Paid rows fails the status filter", async () => {
    const db = openMemoryDb();
    // The fixture has Paid rows for 01HV7QK3... (Cambridge) and 01HV7QK5...
    // (Durham) and 01UNKNOWNFUNDRAISERZZZZZZZ; only the first two are seeded.
    seedFundraiser(db, "01HV7QK3M2N8P4R6T9W1XYZ0AB", "cambridge", 2026);
    seedFundraiser(db, "01HV7QK5C8D2F4G6H9J1KMN3PQ", "durham", 2026);

    const csv = await readFile(FIXTURE_STRIPE_CSV_PATH, "utf8");
    const stripeImport = parseStripePaymentsCsv(csv);
    const result = reconcileDrive(db, stripeImport);

    const statusFilter = result.checks.find((check) => check.name === "Status filter");
    assert.equal(statusFilter?.status, "fail");
    assert.match(statusFilter?.detail ?? "", /01UNKNOWNFUNDRAISERZZZZZZZ/);
  });

  test("with no matching ledger entry, the payout cannot be identified and cross-check/balance-tie honestly report cannot_run, not a false pass or fail", async () => {
    const db = openMemoryDb();
    seedFundraiser(db, "01HV7QK3M2N8P4R6T9W1XYZ0AB", "cambridge", 2026);
    seedFundraiser(db, "01HV7QK5C8D2F4G6H9J1KMN3PQ", "durham", 2026);
    seedFundraiser(db, "01UNKNOWNFUNDRAISERZZZZZZZ", "cambridge", 2026); // make the status filter pass too, isolating this case

    const csv = await readFile(FIXTURE_STRIPE_CSV_PATH, "utf8");
    const stripeImport = parseStripePaymentsCsv(csv);
    const result = reconcileDrive(db, stripeImport);

    assert.equal(result.payout, undefined);
    const crossCheck = result.checks.find((check) => check.name.startsWith("Cross-check"));
    const balanceTie = result.checks.find((check) => check.name.startsWith("Balance tie"));
    assert.equal(crossCheck?.status, "cannot_run");
    assert.equal(balanceTie?.status, "cannot_run");
  });

  test("the self-check is always cannot_run, regardless of input", async () => {
    const db = openMemoryDb();
    const csv = await readFile(FIXTURE_STRIPE_CSV_PATH, "utf8");
    const result = reconcileDrive(db, parseStripePaymentsCsv(csv));
    const selfCheck = result.checks.find((check) => check.name.startsWith("Self-check"));
    assert.equal(selfCheck?.status, "cannot_run");
    assert.match(selfCheck?.detail ?? "", /platform pseudonymous CSV/);
  });
});

// ==================================================================== accounts

describe("buildAccountsReport — against the reconstructed sample ledger (examples/)", () => {
  test("closing cash matches the known reconstructed balance exactly, by fund", () => {
    const db = openSampleBooks();

    const fy = defaultFinancialYear(db);
    const report = buildAccountsReport(db, fy);

    // The unresolved £80 designated gift stays designated, while written donor
    // consent moved the Durham £65 to National unrestricted.
    assert.equal(report.closingCash.unrestrictedPence, 634_326);
    assert.equal(report.closingCash.restrictedPence, 511_598);
    assert.equal(report.closingCash.totalPence, 1_145_924);
    assert.equal(report.chapterRestrictedPence, 503_598);
    assert.equal(report.liabilities.amfPassThroughPence, 0);
    assert.equal(report.liabilities.designatedPence, 8_000);

    db.close();
  });

  test("the fundamental accounting identity holds: opening + net movement + transfers = closing, both per-fund and in total", () => {
    const db = openSampleBooks();

    const fy = defaultFinancialYear(db);
    const report = buildAccountsReport(db, fy);

    const transfersTotal = report.transfers.reduce(
      (total, line) => ({
        unrestrictedPence: total.unrestrictedPence + line.unrestrictedPence,
        restrictedPence: total.restrictedPence + line.restrictedPence,
        totalPence: total.totalPence + line.totalPence,
      }),
      { unrestrictedPence: 0, restrictedPence: 0, totalPence: 0 },
    );

    // Internal transfers must always net to zero in total -- this is the same
    // invariant src/domain/balances.ts checks on the live ledger. If this
    // report's "Transfers between funds" section ever drops a leg again (the
    // bug this file was written to catch), this total stops being zero.
    assert.equal(transfersTotal.totalPence, 0);

    assert.equal(
      report.openingCash.unrestrictedPence + report.netMovement.unrestrictedPence + transfersTotal.unrestrictedPence,
      report.closingCash.unrestrictedPence,
    );
    assert.equal(
      report.openingCash.restrictedPence + report.netMovement.restrictedPence + transfersTotal.restrictedPence,
      report.closingCash.restrictedPence,
    );
    assert.equal(
      report.openingCash.totalPence + report.netMovement.totalPence + transfersTotal.totalPence,
      report.closingCash.totalPence,
    );

    db.close();
  });

  test("receipts total less payments total equals net movement, and the CSV renders without throwing", () => {
    const db = openSampleBooks();

    const fy = defaultFinancialYear(db);
    const report = buildAccountsReport(db, fy);

    assert.equal(report.receiptsTotal.totalPence - report.paymentsTotal.totalPence, report.netMovement.totalPence);

    const csv = formattedAccountsCsv(report);
    assert.match(csv, /Cash funds carried forward \(31 Jul\)/);
    // Sanity: the closing cash figure appears verbatim in the rendered CSV.
    assert.match(csv, /£11,459\.24/);

    db.close();
  });
});

// ====================================================================== eject

describe("ejectToCsv — never exports payee bank details", () => {
  test("payees.csv has no bank_details_encrypted or bank_details_hint column, and the secret bytes appear nowhere in any exported file", () => {
    const db = openMemoryDb();
    const secretMarker = "SECRET-BANK-DETAILS-DO-NOT-EXPORT-4f9a2";

    db.prepare(
      `INSERT INTO payees (id, name, email, chapter_id, bank_details_encrypted, bank_details_hint, created_at, purge_after)
       VALUES (1, 'Test Payee', 'payee@example.com', NULL, ?, ?, ?, NULL)`,
    ).run(Buffer.from(secretMarker, "utf8"), `ends ...${secretMarker.slice(-4)}`, nowIso());

    // Sanity check the fixture itself: the column really does hold the secret,
    // so a passing test below is not vacuous.
    const raw = db.prepare("SELECT bank_details_encrypted AS blob, bank_details_hint AS hint FROM payees WHERE id = 1").get() as {
      blob: Buffer;
      hint: string;
    };
    assert.ok(Buffer.from(raw.blob).includes(secretMarker));
    assert.match(raw.hint, /f9a2$/);

    withTempDir((dir) => {
      const result = ejectToCsv(db, dir);

      const payeesFile = result.files.find((file) => file.table === "payees");
      assert.ok(payeesFile, "expected a payees.csv to be produced");
      const payeesContent = readFileSync(payeesFile!.path, "utf8");
      const header = payeesContent.split("\r\n")[0] ?? "";
      assert.doesNotMatch(header, /bank_details_encrypted/);
      assert.doesNotMatch(header, /bank_details_hint/);
      assert.doesNotMatch(payeesContent, /4f9a2/);
      assert.match(payeesContent, /Test Payee/); // the non-sensitive columns ARE still exported

      // Defence in depth: the secret must not leak into ANY exported file, not
      // just payees.csv (e.g. via a stray join or a copy/paste mistake).
      for (const file of result.files) {
        const content = readFileSync(file.path, "utf8");
        assert.doesNotMatch(content, /4f9a2/, `secret marker leaked into ${file.table}.csv`);
      }
    });
  });

  test("every table in the schema produces a file, and a MANIFEST.csv is written", () => {
    const db = openMemoryDb();
    withTempDir((dir) => {
      const result = ejectToCsv(db, dir);
      const tableNames = result.files.map((file) => file.table);
      for (const expected of [
        "settings",
        "chapters",
        "fundraisers",
        "imports",
        "bank_transactions",
        "stripe_payments",
        "platform_donations",
        "ledger_entries",
        "memo_entries",
        "payees",
        "payment_requests",
        "request_events",
        "ledger_review_events",
        "chapter_tokens",
        "match_receivables",
        "open_items",
        "balances_by_chapter_and_fund",
        "balances_by_fund",
      ]) {
        assert.ok(tableNames.includes(expected), `expected an export for ${expected}`);
      }
      assert.ok(existsSync(join(dir, "MANIFEST.csv")));
    });
  });

  test("every exported table carries the scoped sample-data notice on its rows", () => {
    const db = openMemoryDb();
    db.prepare(`INSERT INTO open_items (ref, title, detail, status, updated_at) VALUES ('OI-NOTICE', 'x', 'y', 'open', ?)`).run(nowIso());
    withTempDir((dir) => {
      const result = ejectToCsv(db, dir);
      for (const file of result.files) {
        const rows = parseCsv(readFileSync(file.path, "utf8"));
        const header = rows[0] ?? [];
        const noticeIndex = header.indexOf("data_notice");
        assert.ok(noticeIndex >= 0, `${file.table}.csv has no data_notice column`);
        for (const row of rows.slice(1).filter((cells) => cells.some((cell) => cell !== ""))) {
          assert.equal(row[noticeIndex], SAMPLE_DATA_NOTICE, `${file.table}.csv row is missing the notice`);
        }
      }
      const openItems = parseCsv(readFileSync(join(dir, "open_items.csv"), "utf8"));
      assert.ok(openItems.length >= 2, "open_items.csv should contain the inserted row");
    });
  });

  test("row counts in the manifest match what is actually in the database, and re-running overwrites cleanly", () => {
    const db = openMemoryDb();
    db.prepare(`INSERT INTO open_items (ref, title, detail, status, updated_at) VALUES ('OI-TEST', 'x', 'y', 'open', ?)`).run(
      nowIso(),
    );

    withTempDir((dir) => {
      const first = ejectToCsv(db, dir);
      const openItemsFile = first.files.find((file) => file.table === "open_items");
      assert.equal(openItemsFile?.rowCount, 1);

      db.prepare(`INSERT INTO open_items (ref, title, detail, status, updated_at) VALUES ('OI-TEST-2', 'x', 'y', 'open', ?)`).run(
        nowIso(),
      );
      const second = ejectToCsv(db, dir);
      const openItemsFile2 = second.files.find((file) => file.table === "open_items");
      assert.equal(openItemsFile2?.rowCount, 2);

      const content = readFileSync(join(dir, "open_items.csv"), "utf8");
      assert.match(content, /OI-TEST-2/);
    });
  });
});

// ================================================================ sample identification

describe("reports built from the sample books identify themselves as sample data", () => {
  test("the reconstruction report opens with the sample-data notice", () => {
    const db = reconstructedSampleDb();
    try {
      const report = renderReconstructionReport(db);
      assert.equal(report.split("\n")[0], SAMPLE_DATA_NOTICE);
      assert.doesNotMatch(report, /confirmed as a transcription error/);
    } finally {
      db.close();
    }
  });

  test("every accounts CSV carries the notice in its first data row", () => {
    const db = reconstructedSampleDb();
    try {
      const fy = defaultFinancialYear(db);
      const report = buildAccountsReport(db, fy);
      const csvs: Record<string, string> = {
        formatted: formattedAccountsCsv(report),
        summary: accountsSummaryCsv(report),
        transactions: allTransactionsCsv(db, fy),
      };
      for (const [name, csv] of Object.entries(csvs)) {
        assert.equal(parseCsv(csv)[1]?.[0], SAMPLE_DATA_NOTICE, name);
      }
      const notes = parseCsv(accountsNotesCsv(db, report));
      assert.equal(notes[1]?.[0], "Sample data");
      assert.ok(notes[1]?.[1]?.startsWith(SAMPLE_DATA_NOTICE));
      assert.ok(!notes.some((row) => /Raise holds no endowment fund/.test(row[1] ?? "")));
    } finally {
      db.close();
    }
  });
});

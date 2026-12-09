import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import type { Db } from "../src/db/index.ts";
import { openMemoryDb } from "../src/db/index.ts";
import {
  PLATFORM_DONATION_COLUMNS,
  parsePlatformDonationsCsv,
} from "../src/platform/donations.ts";
import {
  importPlatformDonationsCsv,
  loadPlatformDonationAggregates,
  loadPlatformDonations,
} from "../src/platform/import.ts";

const CAMBRIDGE_FUNDRAISER = "fund-cambridge-2026";
const UCL_FUNDRAISER = "fund-ucl-2026";

const HEADERS = [
  "donorEmail",
  "matchFundingAmount",
  "id",
  "addressLine1",
  "charity",
  "donationCounted",
  "giftAidAmount",
  "createdAt",
  "stripeCustomerId",
  "fundraiserId",
  "contributionAmount",
  "donorName",
  "donationAmount",
] as const;

type SyntheticRow = Record<(typeof HEADERS)[number], string>;

function donationRow(overrides: Partial<SyntheticRow> = {}): SyntheticRow {
  return {
    donorEmail: "private.donor@example.com",
    matchFundingAmount: "500",
    id: "donation-one",
    addressLine1: "1 Secret Street",
    charity: "AMF",
    donationCounted: "true",
    giftAidAmount: "250",
    createdAt: String(Date.parse("2026-04-24T12:00:00Z") / 1000),
    stripeCustomerId: "cus_private_123",
    fundraiserId: CAMBRIDGE_FUNDRAISER,
    contributionAmount: "75",
    donorName: "Private Donor",
    donationAmount: "1000",
    ...overrides,
  };
}

function platformCsv(rows: readonly SyntheticRow[], headers: readonly string[] = HEADERS): string {
  const escape = (value: string): string =>
    /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
  return [
    headers.join(","),
    ...rows.map((row) => headers.map((header) => escape(row[header as keyof SyntheticRow] ?? "")).join(",")),
  ].join("\n") + "\n";
}

function setupDb(): Db {
  const db = openMemoryDb();
  db.exec(`
    INSERT INTO chapters (id, name, aliases, status, is_national, notes)
      VALUES ('cambridge', 'Cambridge', '', 'active', 0, ''),
             ('ucl', 'UCL', '', 'active', 0, '');
    INSERT INTO fundraisers (id, chapter_id, year, internal_name)
      VALUES ('${CAMBRIDGE_FUNDRAISER}', 'cambridge', 2026, 'Cambridge 2026'),
             ('${UCL_FUNDRAISER}', 'ucl', 2026, 'UCL 2026');
  `);
  return db;
}

describe("platform donation CSV privacy and validation", () => {
  test("parses by header name, retains only counted rows and hashes the raw file", () => {
    const counted = donationRow();
    const excluded = donationRow({ id: "donation-excluded", donationCounted: "false" });
    const text = platformCsv([counted, excluded], [...HEADERS].reverse());
    const parsed = parsePlatformDonationsCsv(text);

    assert.equal(parsed.sourceRowCount, 2);
    assert.equal(parsed.discardedRowCount, 1);
    assert.equal(parsed.sha256, createHash("sha256").update(text).digest("hex"));
    assert.deepEqual(parsed.donations, [
      {
        id: "donation-one",
        createdAt: Date.parse("2026-04-24T12:00:00Z") / 1000,
        charity: "AMF",
        donationCounted: true,
        fundraiserId: CAMBRIDGE_FUNDRAISER,
        donationAmount: 1000,
        matchFundingAmount: 500,
        contributionAmount: 75,
        giftAidAmount: 250,
      },
    ]);
  });

  test("never retains donor PII or Stripe customer identifiers", () => {
    const text = platformCsv([donationRow()]);
    assert.match(text, /private\.donor@example\.com|1 Secret Street|cus_private_123/);

    const serialised = JSON.stringify(parsePlatformDonationsCsv(text));
    assert.doesNotMatch(
      serialised,
      /private\.donor@example\.com|1 Secret Street|Private Donor|cus_private_123/,
    );
    assert.deepEqual(
      Object.keys(parsePlatformDonationsCsv(text).donations[0]!).sort(),
      Object.keys(PLATFORM_DONATION_COLUMNS).sort(),
    );
  });

  test("rejects a renamed or missing accounting header", () => {
    const headers = HEADERS.map((header) =>
      header === "matchFundingAmount" ? "matchingAmount" : header,
    );
    assert.throws(
      () => parsePlatformDonationsCsv(platformCsv([donationRow()], headers)),
      /matchFundingAmount/,
    );
  });

  test("validates every boolean, timestamp, amount and required identity value", async (t) => {
    const cases: Array<[string, Partial<SyntheticRow>, RegExp]> = [
      ["unknown boolean", { donationCounted: "yes" }, /known boolean true or false/],
      ["empty id", { id: "" }, /id must not be empty/],
      ["empty charity", { charity: "" }, /charity must not be empty/],
      ["empty fundraiser", { fundraiserId: "" }, /fundraiserId must not be empty/],
      ["fractional pence", { donationAmount: "12.50" }, /integer number of pence/],
      ["blank pence", { giftAidAmount: "" }, /integer number of pence/],
      ["non timestamp", { createdAt: "24 April" }, /Unix timestamp/],
      ["zero timestamp", { createdAt: "0" }, /timestamp range/],
    ];

    for (const [name, overrides, expected] of cases) {
      await t.test(name, () => {
        assert.throws(() => parsePlatformDonationsCsv(platformCsv([donationRow(overrides)])), expected);
      });
    }
  });

  test("validates malformed rows even when donationCounted is false", () => {
    const row = donationRow({ donationCounted: "false", contributionAmount: "not-pence" });
    assert.throws(() => parsePlatformDonationsCsv(platformCsv([row])), /contributionAmount/);
  });

  test("rejects duplicate donation ids within one snapshot", () => {
    const row = donationRow();
    assert.throws(
      () => parsePlatformDonationsCsv(platformCsv([row, row])),
      /duplicate platform donation id/,
    );
  });
});

describe("platform donation import", () => {
  test("stores only counted accounting fields and exact-file re-import is a no-op", () => {
    const db = setupDb();
    const text = platformCsv([
      donationRow(),
      donationRow({ id: "donation-excluded", donationCounted: "false" }),
    ]);
    const first = importPlatformDonationsCsv(db, text, "/tmp/private/platform.csv");
    assert.equal(first.inserted, 1);
    assert.equal(first.alreadyPresent, 0);
    assert.equal(first.fileAlreadyImported, false);

    const imported = db.prepare("SELECT * FROM platform_donations").all();
    assert.equal(imported.length, 1);
    assert.doesNotMatch(
      JSON.stringify(imported),
      /private\.donor@example\.com|1 Secret Street|Private Donor|cus_private_123/,
    );
    const importRow = db
      .prepare("SELECT kind, filename, row_count AS rowCount FROM imports WHERE id = ?")
      .get(first.importId) as { kind: string; filename: string; rowCount: number };
    assert.deepEqual({ ...importRow }, {
      kind: "platform-donations",
      filename: "platform.csv",
      rowCount: 1,
    });

    const again = importPlatformDonationsCsv(db, text, "renamed.csv");
    assert.equal(again.fileAlreadyImported, true);
    assert.equal(again.importId, first.importId);
    assert.equal(again.inserted, 0);
    assert.equal(again.alreadyPresent, 1);
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM imports").get() as { count: number }).count,
      1,
    );
  });

  test("accepts an equal id across a different snapshot but fails closed if accounting changed", () => {
    const db = setupDb();
    const first = platformCsv([donationRow()]);
    importPlatformDonationsCsv(db, first, "first.csv");

    // PII is outside the accounting equality boundary, but still changes the
    // raw-file hash so this is recorded as a separate snapshot import.
    const sameAccounting = platformCsv([
      donationRow({ donorEmail: "updated-private@example.com" }),
    ]);
    const second = importPlatformDonationsCsv(db, sameAccounting, "second.csv");
    assert.equal(second.fileAlreadyImported, false);
    assert.equal(second.inserted, 0);
    assert.equal(second.alreadyPresent, 1);

    const changedAccounting = platformCsv([
      donationRow({ donorEmail: "third@example.com", donationAmount: "1001" }),
    ]);
    assert.throws(
      () => importPlatformDonationsCsv(db, changedAccounting, "third.csv"),
      /changed across snapshots \(donationAmount\)/,
    );
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM imports").get() as { count: number }).count,
      2,
      "the conflicting snapshot import must roll back",
    );
    assert.equal(
      (
        db.prepare("SELECT donation_amount_pence AS amount FROM platform_donations").get() as {
          amount: number;
        }
      ).amount,
      1000,
    );
  });

  test("rejects an unknown fundraiser before writing an import record", () => {
    const db = setupDb();
    const text = platformCsv([donationRow({ fundraiserId: "unknown-fundraiser" })]);
    assert.throws(() => importPlatformDonationsCsv(db, text, "unknown.csv"), /unknown fundraiser id/);
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM imports").get() as { count: number }).count,
      0,
    );
  });
});

describe("platform donation loading and aggregation", () => {
  function importedDb(): Db {
    const db = setupDb();
    const april = donationRow({
      id: "april-cambridge",
      createdAt: String(Date.parse("2026-04-24T12:00:00Z") / 1000),
      fundraiserId: CAMBRIDGE_FUNDRAISER,
      charity: "AMF",
      donationAmount: "1000",
      matchFundingAmount: "500",
      contributionAmount: "75",
      giftAidAmount: "250",
    });
    const may = donationRow({
      id: "may-ucl",
      createdAt: String(Date.parse("2026-05-07T09:30:00Z") / 1000),
      fundraiserId: UCL_FUNDRAISER,
      charity: "Healing for Gaza",
      donationAmount: "2000",
      matchFundingAmount: "250",
      contributionAmount: "0",
      giftAidAmount: "0",
    });
    importPlatformDonationsCsv(db, platformCsv([may, april]), "two-chapters.csv");
    return db;
  }

  test("loads rows through an inclusive date or timestamp cutoff", () => {
    const db = importedDb();
    assert.deepEqual(
      loadPlatformDonations(db, { cutoff: "2026-04-30" }).map((row) => row.id),
      ["april-cambridge"],
    );
    assert.deepEqual(
      loadPlatformDonations(db, {
        cutoff: Date.parse("2026-05-07T09:30:00Z") / 1000,
      }).map((row) => row.id),
      ["april-cambridge", "may-ucl"],
    );
    assert.deepEqual(
      loadPlatformDonations(db, { cutoff: "2026-04-24T11:59:59Z" }),
      [],
    );
    assert.throws(
      () => loadPlatformDonations(db, { cutoff: "2026-04-30T12:00:00" }),
      /timezone/,
    );
  });

  test("filters by chapter, fundraiser or charity", () => {
    const db = importedDb();
    assert.deepEqual(
      loadPlatformDonations(db, { chapterId: "ucl" }).map((row) => row.id),
      ["may-ucl"],
    );
    assert.deepEqual(
      loadPlatformDonations(db, { fundraiserId: CAMBRIDGE_FUNDRAISER }).map((row) => row.id),
      ["april-cambridge"],
    );
    assert.deepEqual(
      loadPlatformDonations(db, { charity: "AMF" }).map((row) => row.id),
      ["april-cambridge"],
    );
  });

  test("aggregates the same filtered data by chapter, fundraiser and charity", () => {
    const db = importedDb();
    const aggregate = loadPlatformDonationAggregates(db);
    assert.deepEqual(aggregate.totals, {
      count: 2,
      donationAmount: 3000,
      matchFundingAmount: 750,
      contributionAmount: 75,
      giftAidAmount: 250,
    });
    assert.deepEqual(aggregate.byChapter.cambridge, {
      count: 1,
      donationAmount: 1000,
      matchFundingAmount: 500,
      contributionAmount: 75,
      giftAidAmount: 250,
    });
    assert.equal(aggregate.byChapter.ucl?.donationAmount, 2000);
    assert.equal(aggregate.byFundraiser[CAMBRIDGE_FUNDRAISER]?.matchFundingAmount, 500);
    assert.equal(aggregate.byCharity.AMF?.giftAidAmount, 250);
    assert.equal(aggregate.byCharity["Healing for Gaza"]?.donationAmount, 2000);

    const beforeMay = loadPlatformDonationAggregates(db, { cutoff: "2026-04-30" });
    assert.equal(beforeMay.totals.count, 1);
    assert.equal(beforeMay.byChapter.ucl, undefined);
  });
});

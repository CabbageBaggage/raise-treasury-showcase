import { basename } from "node:path";
import { isRealDate } from "../core/dates.ts";
import type { Db } from "../db/index.ts";
import { nowIso, transact } from "../db/index.ts";
import {
  aggregatePlatformDonations,
  parsePlatformDonationsCsv,
  type PlatformDonation,
  type PlatformDonationAggregates,
  type PlatformDonationsSnapshot,
} from "./donations.ts";

export type PlatformDonationImportResult = {
  readonly importId: number;
  readonly parsed: PlatformDonationsSnapshot;
  readonly inserted: number;
  readonly alreadyPresent: number;
  readonly fileAlreadyImported: boolean;
};

/**
 * Persist one pseudonymous platform snapshot. The destination deliberately
 * has no donor columns. A changed copy of an existing donation id fails the
 * entire transaction, because platform rows are mutable and silently taking
 * the latest copy would rewrite history.
 */
export function importPlatformDonationsCsv(
  db: Db,
  text: string,
  filename: string,
): PlatformDonationImportResult {
  const parsed = parsePlatformDonationsCsv(text);
  const exactImport = db
    .prepare(`SELECT id FROM imports WHERE kind = 'platform-donations' AND sha256 = ?`)
    .get(parsed.sha256) as { id: number } | undefined;

  if (exactImport !== undefined) {
    return {
      importId: exactImport.id,
      parsed,
      inserted: 0,
      alreadyPresent: parsed.donations.length,
      fileAlreadyImported: true,
    };
  }

  return transact(db, () => {
    assertKnownFundraisers(db, parsed.donations);

    const importRow = db
      .prepare(
        `INSERT INTO imports (kind, filename, sha256, imported_at, row_count, notes)
         VALUES ('platform-donations', ?, ?, ?, ?, ?)`,
      )
      .run(
        basename(filename),
        parsed.sha256,
        nowIso(),
        parsed.donations.length,
        "Only counted, donor-free accounting fields from the platform export are retained.",
      );
    const importId = Number(importRow.lastInsertRowid);

    const findExisting = db.prepare(
      `SELECT id, created_at AS createdAt, charity, fundraiser_id AS fundraiserId,
              donation_amount_pence AS donationAmount,
              match_funding_amount_pence AS matchFundingAmount,
              contribution_amount_pence AS contributionAmount,
              gift_aid_amount_pence AS giftAidAmount
         FROM platform_donations WHERE id = ?`,
    );
    const insert = db.prepare(
      `INSERT INTO platform_donations
         (id, import_id, created_at, charity, fundraiser_id, donation_amount_pence,
          match_funding_amount_pence, contribution_amount_pence, gift_aid_amount_pence)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    let inserted = 0;
    let alreadyPresent = 0;
    for (const donation of parsed.donations) {
      const existing = findExisting.get(donation.id) as StoredPlatformDonation | undefined;
      if (existing !== undefined) {
        assertSameDonation(existing, donation);
        alreadyPresent += 1;
        continue;
      }

      insert.run(
        donation.id,
        importId,
        donation.createdAt,
        donation.charity,
        donation.fundraiserId,
        donation.donationAmount,
        donation.matchFundingAmount,
        donation.contributionAmount,
        donation.giftAidAmount,
      );
      inserted += 1;
    }

    return { importId, parsed, inserted, alreadyPresent, fileAlreadyImported: false };
  });
}

type StoredPlatformDonation = Omit<PlatformDonation, "donationCounted">;

function assertKnownFundraisers(db: Db, donations: readonly PlatformDonation[]): void {
  const known = new Set(
    (db.prepare(`SELECT id FROM fundraisers`).all() as Array<{ id: string }>).map((row) => row.id),
  );
  const unknown = [...new Set(donations.map((donation) => donation.fundraiserId))]
    .filter((fundraiserId) => !known.has(fundraiserId))
    .sort();
  if (unknown.length > 0) {
    throw new Error(
      `Platform import references unknown fundraiser id(s): ${unknown.join(", ")}. ` +
        "Add the fundraiser-to-chapter reference data before importing this snapshot.",
    );
  }
}

const ACCOUNTING_FIELDS = [
  "createdAt",
  "charity",
  "fundraiserId",
  "donationAmount",
  "matchFundingAmount",
  "contributionAmount",
  "giftAidAmount",
] as const satisfies readonly (keyof StoredPlatformDonation)[];

function assertSameDonation(existing: StoredPlatformDonation, incoming: PlatformDonation): void {
  const changed = ACCOUNTING_FIELDS.filter((field) => existing[field] !== incoming[field]);
  if (changed.length > 0) {
    throw new Error(
      `Platform donation ${JSON.stringify(incoming.id)} changed across snapshots ` +
        `(${changed.join(", ")}). Import stopped without changing stored data.`,
    );
  }
}

export type PlatformDonationCutoff = number | string | Date;

export type PlatformDonationFilter = {
  /** Inclusive UTC cutoff: Unix seconds, an ISO timestamp, or an ISO date. */
  readonly cutoff?: PlatformDonationCutoff;
  readonly chapterId?: string;
  readonly fundraiserId?: string;
  readonly charity?: string;
};

/** Load the same nine-field, donor-free shape returned by the parser. */
export function loadPlatformDonations(
  db: Db,
  filter: PlatformDonationFilter = {},
): PlatformDonation[] {
  const clauses: string[] = [];
  const values: Array<string | number> = [];

  if (filter.cutoff !== undefined) {
    clauses.push("d.created_at <= ?");
    values.push(cutoffTimestamp(filter.cutoff));
  }
  if (filter.chapterId !== undefined) {
    clauses.push(
      "EXISTS (SELECT 1 FROM fundraisers f WHERE f.id = d.fundraiser_id AND f.chapter_id = ?)",
    );
    values.push(requireFilterValue(filter.chapterId, "chapterId"));
  }
  if (filter.fundraiserId !== undefined) {
    clauses.push("d.fundraiser_id = ?");
    values.push(requireFilterValue(filter.fundraiserId, "fundraiserId"));
  }
  if (filter.charity !== undefined) {
    clauses.push("d.charity = ?");
    values.push(requireFilterValue(filter.charity, "charity"));
  }

  const rows = db
    .prepare(
      `SELECT d.id, d.created_at AS createdAt, d.charity, d.fundraiser_id AS fundraiserId,
              d.donation_amount_pence AS donationAmount,
              d.match_funding_amount_pence AS matchFundingAmount,
              d.contribution_amount_pence AS contributionAmount,
              d.gift_aid_amount_pence AS giftAidAmount
         FROM platform_donations d
        ${clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`}
        ORDER BY d.created_at, d.id`,
    )
    .all(...values) as unknown as StoredPlatformDonation[];

  return rows.map((row) => ({ ...row, donationCounted: true }));
}

/** Load, cutoff/filter, then group by chapter, fundraiser and charity. */
export function loadPlatformDonationAggregates(
  db: Db,
  filter: PlatformDonationFilter = {},
): PlatformDonationAggregates {
  const chapterByFundraiser = new Map(
    (
      db.prepare(`SELECT id, chapter_id AS chapterId FROM fundraisers`).all() as Array<{
        id: string;
        chapterId: string;
      }>
    ).map((row) => [row.id, row.chapterId]),
  );
  return aggregatePlatformDonations(
    loadPlatformDonations(db, filter),
    (fundraiserId) => chapterByFundraiser.get(fundraiserId),
  );
}

function requireFilterValue(value: string, field: string): string {
  const trimmed = value.trim();
  if (trimmed === "") throw new Error(`${field} filter must not be empty.`);
  return trimmed;
}

function cutoffTimestamp(cutoff: PlatformDonationCutoff): number {
  if (typeof cutoff === "number") {
    if (!Number.isSafeInteger(cutoff) || cutoff <= 0) {
      throw new Error("Platform donation cutoff must be a positive Unix timestamp in whole seconds.");
    }
    return cutoff;
  }

  if (cutoff instanceof Date) {
    const milliseconds = cutoff.getTime();
    if (!Number.isFinite(milliseconds)) throw new Error("Platform donation cutoff Date is invalid.");
    return Math.floor(milliseconds / 1000);
  }

  const value = cutoff.trim();
  if (/^\d+$/.test(value)) return cutoffTimestamp(Number(value));
  if (isRealDate(value)) {
    return Math.floor(Date.parse(`${value}T23:59:59.999Z`) / 1000);
  }

  // Timestamps without a timezone are ambiguous on a treasurer's laptop and
  // a UTC production server, so only explicitly zoned ISO timestamps qualify.
  if (!/^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) {
    throw new Error(
      "Platform donation cutoff must be Unix seconds, an ISO date, or an ISO timestamp with a timezone.",
    );
  }
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) {
    throw new Error("Platform donation cutoff timestamp is invalid.");
  }
  return Math.floor(milliseconds / 1000);
}

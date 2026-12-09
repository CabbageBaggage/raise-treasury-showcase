import { createHash } from "node:crypto";
import { HeaderIndex, isBlankRow, parseCsv, type CsvRow } from "../core/csv.ts";
import type { Pence } from "../core/money.ts";

/**
 * The deliberately small accounting boundary for a platform pseudonymous
 * export. Only the accounting columns listed below are read; every other
 * column in an upload is ignored and never returned, logged or persisted.
 */
export const PLATFORM_DONATION_COLUMNS = {
  id: "id",
  createdAt: "createdAt",
  charity: "charity",
  donationCounted: "donationCounted",
  fundraiserId: "fundraiserId",
  donationAmount: "donationAmount",
  matchFundingAmount: "matchFundingAmount",
  contributionAmount: "contributionAmount",
  giftAidAmount: "giftAidAmount",
} as const;

export type PlatformDonation = {
  readonly id: string;
  /** Unix timestamp in whole UTC seconds, exactly as represented by the export. */
  readonly createdAt: number;
  readonly charity: string;
  /** Always true: false rows are validated, then discarded at the boundary. */
  readonly donationCounted: true;
  readonly fundraiserId: string;
  readonly donationAmount: Pence;
  readonly matchFundingAmount: Pence;
  readonly contributionAmount: Pence;
  readonly giftAidAmount: Pence;
};

export type PlatformDonationsSnapshot = {
  /** Only rows whose validated donationCounted field is true. */
  readonly donations: readonly PlatformDonation[];
  readonly sourceRowCount: number;
  readonly discardedRowCount: number;
  /** Hash of the raw bytes represented by the supplied text, before parsing. */
  readonly sha256: string;
};

export type PlatformDonationTotals = {
  readonly count: number;
  readonly donationAmount: Pence;
  readonly matchFundingAmount: Pence;
  readonly contributionAmount: Pence;
  readonly giftAidAmount: Pence;
};

export type PlatformDonationAggregates = {
  readonly totals: PlatformDonationTotals;
  readonly byChapter: Readonly<Record<string, PlatformDonationTotals>>;
  readonly byFundraiser: Readonly<Record<string, PlatformDonationTotals>>;
  readonly byCharity: Readonly<Record<string, PlatformDonationTotals>>;
};

/** Group key used when reference data does not yet map a fundraiser. */
export const UNMAPPED_CHAPTER_ID = "unmapped";

/**
 * Parse by header name because separate fundraiser exports need not share a
 * column order. Every data row is validated before donationCounted=false rows are
 * discarded, so a malformed snapshot can never look valid just because its
 * broken row would not contribute to a total.
 */
export function parsePlatformDonationsCsv(text: string): PlatformDonationsSnapshot {
  const rows = parseCsv(text);
  if (rows.length === 0) {
    throw new Error("Platform donations export is empty: no header row found.");
  }

  const headers = new HeaderIndex(rows[0]!);
  headers.requireAll(Object.values(PLATFORM_DONATION_COLUMNS));

  const donations: PlatformDonation[] = [];
  const seenIds = new Set<string>();
  let sourceRowCount = 0;
  let discardedRowCount = 0;

  for (let index = 1; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (isBlankRow(row)) continue;
    sourceRowCount += 1;

    const parsed = readDonation(headers, row, index + 1);
    if (seenIds.has(parsed.id)) {
      throw new Error(`Line ${index + 1}: duplicate platform donation id ${JSON.stringify(parsed.id)}.`);
    }
    seenIds.add(parsed.id);

    if (!parsed.donationCounted) {
      discardedRowCount += 1;
      continue;
    }
    donations.push({ ...parsed, donationCounted: true });
  }

  if (sourceRowCount === 0) {
    throw new Error("Platform donations export contained no donation rows.");
  }

  return {
    donations,
    sourceRowCount,
    discardedRowCount,
    sha256: createHash("sha256").update(text).digest("hex"),
  };
}

type ParsedDonation = Omit<PlatformDonation, "donationCounted"> & {
  readonly donationCounted: boolean;
};

function readDonation(headers: HeaderIndex, row: CsvRow, sourceLine: number): ParsedDonation {
  const id = requireNonempty(headers.require(row, PLATFORM_DONATION_COLUMNS.id), "id", sourceLine);
  const charity = requireNonempty(
    headers.require(row, PLATFORM_DONATION_COLUMNS.charity),
    "charity",
    sourceLine,
  );
  const fundraiserId = requireNonempty(
    headers.require(row, PLATFORM_DONATION_COLUMNS.fundraiserId),
    "fundraiserId",
    sourceLine,
  );

  return {
    id,
    createdAt: parseTimestamp(
      headers.require(row, PLATFORM_DONATION_COLUMNS.createdAt),
      sourceLine,
    ),
    charity,
    donationCounted: parseBoolean(
      headers.require(row, PLATFORM_DONATION_COLUMNS.donationCounted),
      sourceLine,
    ),
    fundraiserId,
    donationAmount: parsePenceInteger(
      headers.require(row, PLATFORM_DONATION_COLUMNS.donationAmount),
      "donationAmount",
      sourceLine,
    ),
    matchFundingAmount: parsePenceInteger(
      headers.require(row, PLATFORM_DONATION_COLUMNS.matchFundingAmount),
      "matchFundingAmount",
      sourceLine,
    ),
    contributionAmount: parsePenceInteger(
      headers.require(row, PLATFORM_DONATION_COLUMNS.contributionAmount),
      "contributionAmount",
      sourceLine,
    ),
    giftAidAmount: parsePenceInteger(
      headers.require(row, PLATFORM_DONATION_COLUMNS.giftAidAmount),
      "giftAidAmount",
      sourceLine,
    ),
  };
}

function requireNonempty(value: string, field: string, sourceLine: number): string {
  if (value === "") throw new Error(`Line ${sourceLine}: ${field} must not be empty.`);
  return value;
}

function parseBoolean(value: string, sourceLine: number): boolean {
  switch (value.toLowerCase()) {
    case "true":
      return true;
    case "false":
      return false;
    default:
      throw new Error(
        `Line ${sourceLine}: donationCounted must be the known boolean true or false.`,
      );
  }
}

function parseTimestamp(value: string, sourceLine: number): number {
  if (!/^\d+$/.test(value)) {
    throw new Error(`Line ${sourceLine}: createdAt must be a Unix timestamp in whole seconds.`);
  }
  const timestamp = Number(value);
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
    throw new Error(`Line ${sourceLine}: createdAt is outside the supported timestamp range.`);
  }
  return timestamp;
}

function parsePenceInteger(value: string, field: string, sourceLine: number): Pence {
  if (!/^[+-]?\d+$/.test(value)) {
    throw new Error(`Line ${sourceLine}: ${field} must be an integer number of pence.`);
  }
  const pence = Number(value);
  if (!Number.isSafeInteger(pence)) {
    throw new Error(`Line ${sourceLine}: ${field} is outside the supported pence range.`);
  }
  return pence;
}

/** Build every useful accounting grouping from the same filtered row set. */
export function aggregatePlatformDonations(
  donations: readonly PlatformDonation[],
  chapterForFundraiser: (fundraiserId: string) => string | undefined = () => undefined,
): PlatformDonationAggregates {
  const byChapter: Record<string, PlatformDonationTotals> = {};
  const byFundraiser: Record<string, PlatformDonationTotals> = {};
  const byCharity: Record<string, PlatformDonationTotals> = {};

  for (const donation of donations) {
    addToGroup(byChapter, chapterForFundraiser(donation.fundraiserId) ?? UNMAPPED_CHAPTER_ID, donation);
    addToGroup(byFundraiser, donation.fundraiserId, donation);
    addToGroup(byCharity, donation.charity, donation);
  }

  return {
    totals: sumPlatformDonations(donations),
    byChapter,
    byFundraiser,
    byCharity,
  };
}

export function sumPlatformDonations(
  donations: readonly PlatformDonation[],
): PlatformDonationTotals {
  return donations.reduce<PlatformDonationTotals>(
    (totals, donation) => ({
      count: totals.count + 1,
      donationAmount: totals.donationAmount + donation.donationAmount,
      matchFundingAmount: totals.matchFundingAmount + donation.matchFundingAmount,
      contributionAmount: totals.contributionAmount + donation.contributionAmount,
      giftAidAmount: totals.giftAidAmount + donation.giftAidAmount,
    }),
    emptyTotals(),
  );
}

function addToGroup(
  groups: Record<string, PlatformDonationTotals>,
  key: string,
  donation: PlatformDonation,
): void {
  const previous = groups[key] ?? emptyTotals();
  groups[key] = {
    count: previous.count + 1,
    donationAmount: previous.donationAmount + donation.donationAmount,
    matchFundingAmount: previous.matchFundingAmount + donation.matchFundingAmount,
    contributionAmount: previous.contributionAmount + donation.contributionAmount,
    giftAidAmount: previous.giftAidAmount + donation.giftAidAmount,
  };
}

function emptyTotals(): PlatformDonationTotals {
  return {
    count: 0,
    donationAmount: 0,
    matchFundingAmount: 0,
    contributionAmount: 0,
    giftAidAmount: 0,
  };
}

/**
 * Dates are stored as ISO "YYYY-MM-DD" strings — sortable, unambiguous, and
 * safe in SQLite. Conversion happens at the edges.
 *
 * The Co-op writes DD/MM/YYYY. The old Google Form wrote US M/D/YYYY. The
 * platform writes unix seconds. Mixing these up silently reorders the ledger,
 * so every parser here is explicit about which format it accepts.
 */

export type IsoDate = string;

const UK_DATE_RE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Parse DD/MM/YYYY (Co-op bank export) to ISO. */
export function parseUkDate(input: string): IsoDate {
  const match = UK_DATE_RE.exec(input.trim());
  if (!match) throw new Error(`Not a DD/MM/YYYY date: ${JSON.stringify(input)}`);

  const [, day = "", month = "", year = ""] = match;
  const iso = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  if (!isRealDate(iso)) throw new Error(`Not a real calendar date: ${JSON.stringify(input)}`);
  return iso;
}

/** True if the string is a well-formed, real ISO date. */
export function isRealDate(value: string): boolean {
  const match = ISO_DATE_RE.exec(value);
  if (!match) return false;

  const [, year = "", month = "", day = ""] = match;
  const date = new Date(`${value}T00:00:00Z`);
  return (
    date.getUTCFullYear() === Number(year) &&
    date.getUTCMonth() + 1 === Number(month) &&
    date.getUTCDate() === Number(day)
  );
}

/** Cheap test used by the bank parser to tell data rows from junk rows. */
export function looksLikeUkDate(value: string): boolean {
  return UK_DATE_RE.test(value.trim());
}

/** Render ISO back to the UK format people expect in reports. */
/**
 * Present a stored date the way everyone at Raise reads one. Accepts a full
 * timestamp as well as a plain date, because callers hold both and an
 * accidental `2026-08-31T16:10:12Z` used to render as "31T16:10:12Z/08/2026".
 */
export function formatUkDate(iso: string): string {
  const [year = "", month = "", day = ""] = iso.slice(0, 10).split("-");
  return `${day}/${month}/${year}`;
}

/** The same, plus the time of day, for "last signed in" and audit timelines. */
export function formatUkDateTime(iso: string): string {
  const time = iso.slice(11, 16);
  return time === "" ? formatUkDate(iso) : `${formatUkDate(iso)} ${time}`;
}

/**
 * RAISE's financial year runs 1 Aug – 31 Jul. FY "2025/26" starts 2025-08-01.
 */
export function financialYearOf(iso: IsoDate): string {
  const [yearText = "", monthText = ""] = iso.split("-");
  const year = Number(yearText);
  const startYear = Number(monthText) >= 8 ? year : year - 1;
  return `${startYear}/${String((startYear + 1) % 100).padStart(2, "0")}`;
}

export function financialYearStart(financialYear: string): IsoDate {
  const [startYear = ""] = financialYear.split("/");
  return `${startYear}-08-01`;
}

export function financialYearEnd(financialYear: string): IsoDate {
  const [startYear = ""] = financialYear.split("/");
  return `${Number(startYear) + 1}-07-31`;
}

/** A concise, human-readable range for selectors and page context. */
export function financialYearRangeLabel(financialYear: string): string {
  const [startYear = ""] = financialYear.split("/");
  return `1 August ${startYear} – 31 July ${Number(startYear) + 1}`;
}

/** Whole days between two ISO dates (b - a). Used by the duplicate guard. */
export function daysBetween(a: IsoDate, b: IsoDate): number {
  const millis = Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`);
  return Math.round(millis / 86_400_000);
}

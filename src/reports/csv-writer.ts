import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * A small RFC 4180 writer, the counterpart to src/core/csv.ts (which only
 * reads). Written rather than installed for the same reason as the reader:
 * zero dependencies, readable by a successor who has never seen this repo.
 *
 * Every report in src/reports/ that produces a CSV — the eject exporter above
 * all, since it is the mechanism by which the books survive this application
 * being abandoned — goes through this file, so quoting is correct in exactly
 * one place.
 */

export type CsvValue = string | number | boolean | null | undefined;

const NEEDS_QUOTING_RE = /[",\r\n]/;

/**
 * Render one field per RFC 4180: wrap in double quotes if it contains a
 * comma, a double quote, or a line break, doubling any embedded quotes.
 * `null`/`undefined` become an empty field, not the string "null".
 */
export function csvField(value: CsvValue): string {
  if (value === null || value === undefined) return "";
  const raw = typeof value === "string" ? value : String(value);
  // Spreadsheet applications execute these prefixes as formulas even in
  // CSV. Preserve the visible value while forcing string interpretation.
  const text = typeof value === "string" && /^[\t\r ]*[=+\-@]/.test(raw) ? `'${raw}` : raw;
  if (!NEEDS_QUOTING_RE.test(text)) return text;
  return `"${text.replaceAll('"', '""')}"`;
}

/** Render one row of already-ordered values as a single CSV line (no terminator). */
export function csvRow(values: readonly CsvValue[]): string {
  return values.map(csvField).join(",");
}

/**
 * Render a full CSV document: a header row followed by data rows, CRLF line
 * endings (the RFC 4180 default, and what Excel and Google Sheets expect on
 * import without guessing an encoding).
 */
export function toCsv(headers: readonly string[], rows: readonly (readonly CsvValue[])[]): string {
  const lines = [csvRow(headers), ...rows.map((row) => csvRow(row))];
  return lines.join("\r\n") + "\r\n";
}

/**
 * Convenience for the common case of rows-as-objects: pass the header list
 * once, get each value looked up by that same name, in that order. Prevents
 * the classic bug of the header row and the data columns silently drifting
 * apart as fields are added.
 */
export function toCsvFromObjects<T extends Record<string, CsvValue>>(
  headers: readonly (keyof T & string)[],
  rows: readonly T[],
): string {
  return toCsv(
    headers,
    rows.map((row) => headers.map((header) => row[header])),
  );
}

/** Write a CSV document to disk, creating parent directories as needed. */
export function writeCsvFile(path: string, headers: readonly string[], rows: readonly (readonly CsvValue[])[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, toCsv(headers, rows), "utf8");
}

/** Write a CSV document that is already-rendered text (e.g. from toCsv) to disk. */
export function writeCsvText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
}

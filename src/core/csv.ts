/**
 * A small RFC 4180 reader.
 *
 * Written rather than installed on purpose: this repo has one maintainer and a
 * successor who may inherit it cold, so the dependency count stays at zero and
 * the parsing rules stay readable.
 *
 * The house rule this file exists to enforce: rows are addressed BY HEADER
 * NAME, never by column position. A platform can reorder its export columns
 * between versions, and the Co-op pads its rows with blank leading and
 * trailing columns.
 */

export type CsvRow = readonly string[];

/** Split CSV text into raw rows, honouring quotes, escaped quotes and CRLF. */
export function parseCsv(text: string): CsvRow[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let sawAnyCharacter = false;

  // Strip a UTF-8 BOM: Excel and several bank portals emit one.
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  const endField = () => {
    row.push(field);
    field = "";
  };
  const endRow = () => {
    endField();
    rows.push(row);
    row = [];
    sawAnyCharacter = false;
  };

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index]!;

    if (inQuotes) {
      if (char === '"') {
        if (input[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }

    switch (char) {
      case '"':
        inQuotes = true;
        sawAnyCharacter = true;
        break;
      case ",":
        endField();
        sawAnyCharacter = true;
        break;
      case "\r":
        if (input[index + 1] === "\n") index += 1;
        endRow();
        break;
      case "\n":
        endRow();
        break;
      default:
        field += char;
        sawAnyCharacter = true;
    }
  }

  if (inQuotes) throw new Error("Malformed CSV: unterminated quoted field");
  if (sawAnyCharacter || field !== "" || row.length > 0) endRow();

  return rows;
}

/**
 * Reads fields out of a row by header name.
 *
 * Header matching is case-insensitive and whitespace-insensitive, because the
 * Co-op writes "Amount (GBP)" in the file and "Amount (GBP) " in some exports.
 */
export class HeaderIndex {
  readonly #positions: ReadonlyMap<string, number>;
  readonly headers: readonly string[];

  constructor(headerRow: CsvRow) {
    const positions = new Map<string, number>();
    headerRow.forEach((header, position) => {
      const key = normaliseHeader(header);
      if (key !== "" && !positions.has(key)) positions.set(key, position);
    });
    this.#positions = positions;
    this.headers = headerRow.map((header) => header.trim());
  }

  has(header: string): boolean {
    return this.#positions.has(normaliseHeader(header));
  }

  /** Throws if the column is missing — a renamed column must fail loudly. */
  require(row: CsvRow, header: string): string {
    const position = this.#positions.get(normaliseHeader(header));
    if (position === undefined) {
      throw new Error(
        `Column ${JSON.stringify(header)} not found. Columns present: ${this.headers
          .filter((name) => name !== "")
          .join(", ")}`,
      );
    }
    return (row[position] ?? "").trim();
  }

  /** Returns "" for a missing column: use only for genuinely optional fields. */
  optional(row: CsvRow, header: string): string {
    const position = this.#positions.get(normaliseHeader(header));
    return position === undefined ? "" : (row[position] ?? "").trim();
  }

  /** Assert every expected column exists, before importing a single row. */
  requireAll(headers: readonly string[]): void {
    const missing = headers.filter((header) => !this.has(header));
    if (missing.length > 0) {
      throw new Error(
        `Import file is missing expected column(s): ${missing.join(", ")}. ` +
          `Columns present: ${this.headers.filter((name) => name !== "").join(", ")}`,
      );
    }
  }
}

function normaliseHeader(header: string): string {
  return header.trim().toLowerCase().replace(/\s+/g, " ");
}

/** True when every cell in the row is blank. */
export function isBlankRow(row: CsvRow): boolean {
  return row.every((cell) => cell.trim() === "");
}

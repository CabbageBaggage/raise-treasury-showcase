/**
 * Money is always an integer number of pence, everywhere, in every layer.
 * Pounds exist only at the edges: parsing an import, or rendering a report.
 *
 * Never use a float for money. `19.99 * 100` is 1998.9999999999998, so a
 * pounds-to-pence conversion that multiplies will silently lose a penny on
 * some values and not others. `parsePounds` reads the digits instead.
 */

export type Pence = number;

const AMOUNT_RE = /^([+-]?)(\d+)(?:\.(\d{1,2}))?$/;

/**
 * Parse a decimal pounds string (as found in bank and Stripe CSVs) to pence.
 * Accepts "-11574.10", "1,234.56", "£12.30", "-36.7", "(4.20)" for negatives.
 * Rejects anything else rather than guessing — a silently mis-parsed amount is
 * worse than a failed import.
 */
export function parsePounds(input: string): Pence {
  let text = input.trim().replace(/[£,\s]/g, "");
  if (text === "") throw new Error("Cannot parse empty string as an amount");

  // Accounting-style negatives: (4.20)
  let bracketed = false;
  if (text.startsWith("(") && text.endsWith(")")) {
    bracketed = true;
    text = text.slice(1, -1);
  }

  const match = AMOUNT_RE.exec(text);
  if (!match) throw new Error(`Cannot parse ${JSON.stringify(input)} as an amount`);

  const [, sign = "", whole = "0", frac = ""] = match;
  const pence = Number(whole) * 100 + Number(frac.padEnd(2, "0") || "0");
  const negative = sign === "-" || bracketed;
  return negative ? -pence : pence;
}

/** Render pence as GBP for humans: -1157410 -> "-£11,574.10". */
export function formatPence(pence: Pence): string {
  const negative = pence < 0;
  const abs = Math.abs(pence);
  const pounds = Math.trunc(abs / 100).toLocaleString("en-GB");
  const remainder = String(abs % 100).padStart(2, "0");
  return `${negative ? "-" : ""}£${pounds}.${remainder}`;
}

/** Right-aligned amount for report columns. */
export function formatPenceRight(pence: Pence, width: number): string {
  return formatPence(pence).padStart(width, " ");
}

export function sumPence(amounts: readonly Pence[]): Pence {
  return amounts.reduce((total, amount) => total + amount, 0);
}

/** Guard against a non-integer sneaking in from arithmetic done in pounds. */
export function assertPence(value: number, context: string): Pence {
  if (!Number.isInteger(value)) {
    throw new Error(`${context}: ${value} is not a whole number of pence`);
  }
  return value;
}

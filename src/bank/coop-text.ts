import { createHash } from 'node:crypto';
import { parsePounds } from '../core/money.ts';
import { parseCoopCsv, type BankImport } from './coop.ts';

/** The bank's Mini Statement is fixed-width text. Locate columns by their headers. */
export function parseCoopText(text: string): BankImport {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  const labels = ['Transaction date', 'Bank reference', 'Customer reference', 'Type of payment', 'Credit amount', 'Debit amount', 'Balance'] as const;
  const header = lines.findIndex(line => labels.every(label => line.includes(label)));
  if (header < 0) throw new Error('Not a Co-op Mini Statement: transaction column headings are missing.');
  const positions = labels.map(label => lines[header]!.indexOf(label));
  if (positions.some((p,i) => i > 0 && p <= positions[i-1]!)) throw new Error('The Mini Statement column layout is not supported.');
  const rows: string[] = [];
  const sourceLines: number[] = [];
  const quote = (s: string) => '"' + s.replaceAll('"','""') + '"';
  let skipped = 0;
  let previous: { amount: number; balance: number } | undefined;
  for (let i=header+1;i<lines.length;i++) {
    const line = lines[i]!;
    if (!line.trim() || /^\s*\(GBP\)\s*$/.test(line)) { skipped++; continue; }
    if (labels.every(label => line.includes(label))) { skipped++; continue; }
    if (!/^\s*\d{1,2}\/\d{1,2}\/\d{4}\b/.test(line)) throw new Error(`Line ${i+1}: unexpected text in the transaction table. Use the original bank export.`);
    const fields = positions.map((p,j) => line.slice(p,positions[j+1]).trim());
    const [date='', bankReference='', customerReference='', type='', credit='', debit='', balanceText=''] = fields;
    if ((credit === '') === (debit === '')) throw new Error(`Line ${i+1}: exactly one credit or debit amount is required.`);
    const amount = parsePounds(credit || debit);
    if ((credit && amount <= 0) || (debit && amount >= 0)) throw new Error(`Line ${i+1}: the amount sign disagrees with its credit/debit column.`);
    const balance = parsePounds(balanceText);
    // Mini statements list newest first. The newer balance includes its own movement.
    if (previous && previous.balance !== balance + previous.amount) throw new Error(`Line ${i+1}: running balances do not reconcile. Nothing was imported.`);
    previous = { amount, balance };
    // This Mini Statement's Bank reference is the payee name; Customer reference
    // is the payment reference. Map both to the established CSV identity.
    const absolute = Math.abs(amount);
    const pounds = `${amount < 0 ? '-' : ''}${Math.trunc(absolute/100)}.${String(absolute%100).padStart(2,'0')}`;
    rows.push([date,customerReference,type,bankReference,pounds].map(quote).join(','));
    sourceLines.push(i+1);
  }
  const parsed = parseCoopCsv(['Transaction date,Bank reference,Type of payment,Customer reference,Amount (GBP)',...rows].join('\n'));
  return { ...parsed, transactions: parsed.transactions.map((t,i) => ({ ...t, sourceLine: sourceLines[i]! })), skippedRows: skipped, sha256: createHash('sha256').update(text).digest('hex') };
}

export function parseCoopExport(text: string): BankImport {
  return /Transaction date[^\r\n]*,[^\r\n]*Amount \(GBP\)/i.test(text) ? parseCoopCsv(text) : parseCoopText(text);
}

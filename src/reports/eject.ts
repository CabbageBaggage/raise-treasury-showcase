import { join } from "node:path";
import { SAMPLE_DATA_NOTICE } from "./sample-notice.ts";
import type { Db } from "../db/index.ts";
import { chapterName } from "../domain/chapters.ts";
import { chapterBalances, fundBalances } from "../domain/balances.ts";
import { toCsvFromObjects, writeCsvFile, writeCsvText, type CsvValue } from "./csv-writer.ts";

/**
 * The escape hatch the whole design hinges on:
 * dump every table to a CSV a human could load into Google Sheets and carry
 * on without this application. If Bill (or a successor who has never seen
 * this repo) is ever stuck with a dead host and no working Node install, this
 * function is what stands between them and having no books at all.
 *
 * "Complete enough that the books survive the app being abandoned" means
 * every table, not a curated subset — including the ones the request
 * workflow (Phase 2) hasn't started writing to yet, so this function never
 * needs revisiting as those fill up.
 *
 * CRITICAL, non-negotiable rule (the project's data rule: "Never store
 * plaintext bank details anywhere new; encrypted payee store only... Never in
 * plaintext, never in exports"): `payees.bank_details_encrypted` and
 * `payees.bank_details_hint` are never written to a file by this function,
 * under any circumstance. This is enforced two ways, not one: the payees
 * export uses an explicit column allowlist rather than "everything except
 * X" (so a future column added to that table is excluded by default, not
 * included by default), AND `toCsvValue` below refuses outright to stringify
 * any binary (BLOB) column value, so even a mistake in the allowlist would
 * throw instead of silently writing ciphertext to disk.
 */

export type EjectedFile = {
  readonly table: string;
  readonly path: string;
  readonly rowCount: number;
  readonly description: string;
};

export type EjectResult = {
  readonly outDir: string;
  readonly generatedAt: string;
  readonly files: readonly EjectedFile[];
};

type TableSpec = {
  readonly table: string;
  readonly description: string;
  /** When set, ONLY these columns are exported (used for payees). Otherwise every column is. */
  readonly onlyColumns?: readonly string[];
};

const TABLES: readonly TableSpec[] = [
  { table: "settings", description: "Policy knobs (approval threshold, reserves policy, duplicate-guard window, etc.)." },
  { table: "chapters", description: "The canonical chapter registry: id, name, status, lifecycle dates." },
  { table: "fundraisers", description: "Donations-platform fundraiser id to (chapter, year) mapping." },
  { table: "imports", description: "Every file ever imported, checksummed, for idempotent re-import." },
  { table: "bank_transactions", description: "Every Co-op bank row imported. Counterparty sort/account numbers were never captured." },
  { table: "bank_posting_events", description: "Audit events for classifying and posting imported bank rows." },
  { table: "stripe_payments", description: "Imported Stripe Payments CSV rows (donor email/name deliberately never captured)." },
  { table: "platform_donations", description: "Counted platform donation accounting rows. Donor names, email addresses, postal addresses and payment identifiers were never retained." },
  { table: "ledger_entries", description: "The ledger: every external transaction and internal transfer, chapter- and fund-tagged." },
  { table: "memo_entries", description: "In-kind donations over £100: recorded, excluded from cash." },
  {
    table: "payees",
    description:
      "Payment request payees. Bank details are EXCLUDED from this export — see the note in src/reports/eject.ts. " +
      "They were encrypted at rest, treasurer-only, and purged annually; they are never exported in any form.",
    onlyColumns: ["id", "name", "email", "chapter_id", "created_at", "updated_at", "purge_after", "access_removed_at", "legal_hold", "legal_hold_reason"],
  },
  { table: "payment_destination_versions", description: "Frozen payment destination metadata; encrypted details and hints are excluded.", onlyColumns: ["id","payee_id","owner_user_id","account_name","created_at","purged_at","legal_hold","legal_hold_reason"] },
  { table: "payment_requests", description: "The payment request workflow: status, approvals, payment reference." },
  { table: "expense_drafts", description: "Claim review drafts; bearer tokens are excluded.", onlyColumns: ["id","user_id","chapter_id","amount_pence","purpose","receipt_url","receipt_id","receipt_sha256","receipt_judgement","receipt_judgement_reasons","created_at","expires_at","submitted_request_id"] },
  { table: "request_events", description: "The audit trail of every status change on every payment request." },
  { table: "bank_detail_reveal_events", description: "Audited, reasoned bank-detail reveals; no bank details." },
  { table: "bank_detail_purge_runs", description: "Dry-run and applied bank-detail retention jobs." },
  { table: "ledger_review_events", description: "The append-only audit trail for confirming or reclassifying reviewed ledger entries." },
  { table: "budgets", description: "Financial-year budgets and their lifecycle state." },
  { table: "budget_lines", description: "Budget income, cost, allocation and carry-forward lines." },
  { table: "budget_events", description: "Append-only history of budget creation, approval, closure and decisions." },
  { table: "chapter_tokens", description: "Legacy chapter portal credential lifecycle; bearer token values are excluded.", onlyColumns: ["id","chapter_id","issued_at","expires_at","revoked"] },
  { table: "users", description: "Authorised staff and chapter-leader identities and roles." },
  { table: "chapter_invitations", description: "Chapter invitation lifecycle and expiry audit; bearer token values are excluded.", onlyColumns: ["id","email","chapter_id","invited_by","created_at","expires_at","accepted_at","revoked_at"] },
  { table: "chapter_memberships", description: "Chapter-scoped access, training and annual expiry state." },
  { table: "chapter_membership_events", description: "Reasoned chapter-scoped access revocation and reactivation events." },
  { table: "chapter_events", description: "Chapter status and closure audit, including balance disposition." },
  { table: "chapter_cases", description: "Chapter incoming-payment notices and finance questions." },
  { table: "chapter_case_events", description: "Audit trail for chapter submission status changes." },
  { table: "training_attempts", description: "In-house training attempts and outcomes." },
  { table: "training_completions", description: "Training completion evidence and 365-day validity." },
  { table: "receipts", description: "Receipt metadata, hashes, storage references and extraction status (not the files themselves)." },
  { table: "receipt_extraction_events", description: "Append-only automated receipt-extraction decisions and evidence." },
  { table: "notifications", description: "Notification delivery metadata; message bodies and recipient content are excluded.", onlyColumns: ["id","kind","request_id","created_at","sent_at","attempts","last_error","template_version","idempotency_key","provider_id","provider_status","suppressed_at","suppression_reason"] },
  { table: "notification_provider_events", description: "Idempotent, redacted provider delivery events." },
  { table: "recovery_sessions", description: "Recovery session lifecycle; bearer session ids are excluded.", onlyColumns: ["role","label","created_at","expires_at","revoked_at","last_used_at"] },
  { table: "operations_state", description: "Last-success and failure state for scheduled operations." },
  { table: "match_receivables", description: "Match funding owed to Raise's bank account, by funder and chapter." },
  { table: "open_items", description: "The unresolved questions carried as data, so they cannot be forgotten." },
];

export function ejectToCsv(db: Db, outDir: string): EjectResult {
  const generatedAt = new Date().toISOString();
  const files: EjectedFile[] = TABLES.map((spec) => ejectTable(db, outDir, spec));
  files.push(ejectBalancesByChapterAndFund(db, outDir));
  files.push(ejectBalancesByFund(db, outDir));
  writeManifest(outDir, generatedAt, files);
  return { outDir, generatedAt, files };
}

function ejectTable(db: Db, outDir: string, spec: TableSpec): EjectedFile {
  const availableColumns = tableColumns(db, spec.table);
  const columns = spec.onlyColumns === undefined ? availableColumns : spec.onlyColumns.filter((name) => availableColumns.includes(name));
  if (columns.length === 0) {
    throw new Error(`Table ${spec.table} has no exportable columns — refusing to write an empty-schema CSV.`);
  }

  const rows = db.prepare(`SELECT ${columns.map(quoteIdent).join(", ")} FROM ${quoteIdent(spec.table)}`).all() as unknown as Record<
    string,
    unknown
  >[];

  // Every row carries the scoped sample notice so a file downloaded on its own
  // still says the bundled demo books are synthetic, without vouching for
  // anything imported or entered later.
  const path = join(outDir, `${spec.table}.csv`);
  writeCsvFile(
    path,
    [...columns, "data_notice"],
    rows.map((row) => [...columns.map((column) => toCsvValue(row[column])), SAMPLE_DATA_NOTICE]),
  );
  return { table: spec.table, path, rowCount: rows.length, description: spec.description };
}

function ejectBalancesByChapterAndFund(db: Db, outDir: string): EjectedFile {
  const rows = chapterBalances(db);
  const path = join(outDir, "balances_by_chapter_and_fund.csv");
  const text = toCsvFromObjects(
    ["chapter_id", "chapter_name", "fund", "balance_pence", "data_notice"],
    rows.map((row) => ({
      chapter_id: row.chapterId,
      chapter_name: chapterName(row.chapterId),
      fund: row.fund,
      balance_pence: row.balancePence,
      data_notice: SAMPLE_DATA_NOTICE,
    })),
  );
  writeCsvText(path, text);
  return {
    table: "balances_by_chapter_and_fund",
    path,
    rowCount: rows.length,
    description: "Derived: current spendable/liability balance per chapter and fund (a snapshot, not a ledger).",
  };
}

function ejectBalancesByFund(db: Db, outDir: string): EjectedFile {
  const rows = fundBalances(db);
  const path = join(outDir, "balances_by_fund.csv");
  writeCsvFile(
    path,
    ["fund", "balance_pence", "data_notice"],
    rows.map((row) => [row.fund, row.balancePence, SAMPLE_DATA_NOTICE]),
  );
  return {
    table: "balances_by_fund",
    path,
    rowCount: rows.length,
    description: "Derived: current total balance per fund across all chapters (a snapshot, not a ledger).",
  };
}

function writeManifest(outDir: string, generatedAt: string, files: readonly EjectedFile[]): void {
  const path = join(outDir, "MANIFEST.csv");
  writeCsvFile(
    path,
    ["file", "row_count", "description"],
    [
      ["(data_notice)", "", SAMPLE_DATA_NOTICE],
      ["(generated_at)", generatedAt, "Timestamp this eject ran, for comparing snapshots."],
      ...files.map((file) => [`${file.table}.csv`, String(file.rowCount), file.description]),
    ],
  );
}

function tableColumns(db: Db, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all() as unknown as { name: string }[];
  return rows.map((row) => row.name);
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * Refuses to stringify a binary value. The only BLOB column in the schema is
 * payees.bank_details_encrypted, which is already excluded by the allowlist
 * above — this is the second, independent line of defence: even a future
 * mistake in that allowlist would throw here rather than write ciphertext
 * bytes into a CSV cell.
 */
function toCsvValue(value: unknown): CsvValue {
  if (value === null || value === undefined) return null;
  if (value instanceof Uint8Array) {
    throw new Error(
      "Refusing to export a binary (BLOB) column value to CSV. If this is payees.bank_details_encrypted, " +
        "it must stay excluded — see the onlyColumns allowlist in src/reports/eject.ts.",
    );
  }
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number" || typeof value === "string" || typeof value === "boolean") return value;
  return String(value);
}

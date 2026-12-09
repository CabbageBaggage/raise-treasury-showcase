import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import type { Db } from "../db/index.ts";
import { nowIso } from "../db/index.ts";

/**
 * Content-addressed receipt storage.
 *
 * Files live on disk at `<base>/<first two hex chars of the sha256>/<sha256>`
 * (see the schema comment on the `receipts` table in
 * 002-oauth-receipts-training-budget.sql). The hash is the identity: the same
 * bytes uploaded twice are one file on disk and one row here, with the second
 * upload reported back as `deduped: true`. That is exactly the signal
 * `checkDuplicates` in ../domain/requests.ts matches on for `receipt_sha256`
 * — a resubmitted claim usually carries the same receipt file even when the
 * payee name is typed differently, so hashing the bytes catches what matching
 * on typed fields cannot.
 */

export type ExtractionStatus = "not_attempted" | "ok" | "failed" | "unsupported";
export type ExtractionDecision = "manual_review" | "eligible" | "auto_accepted";

export type Receipt = {
  readonly id: number;
  readonly sha256: string;
  readonly originalFilename: string;
  readonly mediaType: string;
  readonly sizeBytes: number;
  readonly storedPath: string;
  readonly uploadedAt: string;
  readonly uploadedBy: string;
  readonly requestId: number | undefined;
  readonly extractionStatus: ExtractionStatus;
  readonly extractionModel: string;
  readonly extractionReasoningEffort: string;
  readonly extractedAt: string | undefined;
  readonly extractedJson: string;
  readonly extractionError: string;
  readonly extractionPromptVersion: string;
  readonly extractionValidationJson: string;
  readonly extractionDecision: ExtractionDecision;
};

export type StoreReceiptInput = {
  readonly bytes: Buffer;
  readonly filename: string;
  readonly mediaType: string;
  readonly uploadedBy: string;
  readonly requestId?: number;
};

export type StoreReceiptResult = {
  readonly id: number;
  readonly sha256: string;
  readonly deduped: boolean;
};

export type ReceiptFilter = {
  readonly requestId?: number;
  readonly extractionStatus?: ExtractionStatus;
};

const RECEIPT_COLUMNS = `
  id, sha256, original_filename AS originalFilename, media_type AS mediaType, size_bytes AS sizeBytes,
  stored_path AS storedPath, uploaded_at AS uploadedAt, uploaded_by AS uploadedBy, request_id AS requestId,
  extraction_status AS extractionStatus, extraction_model AS extractionModel, extracted_at AS extractedAt,
  extraction_reasoning_effort AS extractionReasoningEffort,
  extracted_json AS extractedJson, extraction_error AS extractionError,
  extraction_prompt_version AS extractionPromptVersion,
  extraction_validation_json AS extractionValidationJson,
  extraction_decision AS extractionDecision
`;

type RawReceiptRow = {
  id: number;
  sha256: string;
  originalFilename: string;
  mediaType: string;
  sizeBytes: number;
  storedPath: string;
  uploadedAt: string;
  uploadedBy: string;
  requestId: number | null;
  extractionStatus: string;
  extractionModel: string;
  extractionReasoningEffort: string;
  extractedAt: string | null;
  extractedJson: string;
  extractionError: string;
  extractionPromptVersion: string;
  extractionValidationJson: string;
  extractionDecision: string;
};

function mapReceiptRow(row: RawReceiptRow): Receipt {
  return {
    id: row.id,
    sha256: row.sha256,
    originalFilename: row.originalFilename,
    mediaType: row.mediaType,
    sizeBytes: row.sizeBytes,
    storedPath: row.storedPath,
    uploadedAt: row.uploadedAt,
    uploadedBy: row.uploadedBy,
    requestId: row.requestId ?? undefined,
    extractionStatus: row.extractionStatus as ExtractionStatus,
    extractionModel: row.extractionModel,
    extractionReasoningEffort: row.extractionReasoningEffort,
    extractedAt: row.extractedAt ?? undefined,
    extractedJson: row.extractedJson,
    extractionError: row.extractionError,
    extractionPromptVersion: row.extractionPromptVersion,
    extractionValidationJson: row.extractionValidationJson,
    extractionDecision: row.extractionDecision as ExtractionDecision,
  };
}

/** Base directory receipt files are written under. Overridable so tests and deploys don't collide. */
export function receiptBaseDir(): string {
  return process.env["RAISE_RECEIPT_DIR"] ?? "receipts/";
}

function pathForHash(sha256: string): string {
  return join(receiptBaseDir(), sha256.slice(0, 2), sha256);
}

/**
 * Resolve a stored_path to an absolute path, refusing anything that would
 * land outside the base directory. `storedPath` always comes from the `receipts`
 * table, never from a user-supplied path — this is belt-and-braces against a
 * corrupted or hand-edited row rather than something reachable through normal
 * use, since `pathForHash` only ever builds paths from a computed hash.
 */
function resolveWithinBaseDir(storedPath: string): string {
  const base = resolve(receiptBaseDir());
  const absolute = resolve(storedPath);
  if (absolute !== base && !absolute.startsWith(base + sep)) {
    throw new Error(`Refusing to read a receipt path outside the receipt store: ${storedPath}`);
  }
  return absolute;
}

/**
 * Hash, write-if-new, and record a receipt file. Returns the existing row
 * (with `deduped: true`) rather than writing a second copy when the hash has
 * been seen before.
 */
export function storeReceipt(db: Db, input: StoreReceiptInput): StoreReceiptResult {
  const sha256 = createHash("sha256").update(input.bytes).digest("hex");

  const existing = db.prepare(`SELECT ${RECEIPT_COLUMNS} FROM receipts WHERE sha256 = ?`).get(sha256) as unknown as
    | RawReceiptRow
    | undefined;
  if (existing !== undefined) {
    return { id: existing.id, sha256, deduped: true };
  }

  const storedPath = pathForHash(sha256);
  mkdirSync(dirname(storedPath), { recursive: true });
  if (!existsSync(storedPath)) writeFileSync(storedPath, input.bytes);

  const result = db
    .prepare(
      `INSERT INTO receipts
         (sha256, original_filename, media_type, size_bytes, stored_path, uploaded_at, uploaded_by, request_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      sha256,
      input.filename,
      input.mediaType,
      input.bytes.length,
      storedPath,
      nowIso(),
      input.uploadedBy,
      input.requestId ?? null,
    );

  return { id: Number(result.lastInsertRowid), sha256, deduped: false };
}

export function getReceipt(db: Db, id: number): Receipt | undefined {
  const row = db.prepare(`SELECT ${RECEIPT_COLUMNS} FROM receipts WHERE id = ?`).get(id) as unknown as
    | RawReceiptRow
    | undefined;
  return row === undefined ? undefined : mapReceiptRow(row);
}

export function listReceipts(db: Db, filter: ReceiptFilter = {}): Receipt[] {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (filter.requestId !== undefined) {
    clauses.push("request_id = ?");
    params.push(filter.requestId);
  }
  if (filter.extractionStatus !== undefined) {
    clauses.push("extraction_status = ?");
    params.push(filter.extractionStatus);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .prepare(`SELECT ${RECEIPT_COLUMNS} FROM receipts ${where} ORDER BY uploaded_at DESC, id DESC`)
    .all(...params) as unknown as RawReceiptRow[];
  return rows.map(mapReceiptRow);
}

/** Read the file bytes for a receipt, always via its DB row — never a caller-supplied path. */
export function readReceiptBytes(db: Db, id: number): Buffer {
  const receipt = getReceipt(db, id);
  if (receipt === undefined) throw new Error(`No such receipt ${id}.`);
  return readFileSync(resolveWithinBaseDir(receipt.storedPath));
}

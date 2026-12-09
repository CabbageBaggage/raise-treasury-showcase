import OpenAI from "openai";
import type { Db } from "../db/index.ts";
import { nowIso, transact } from "../db/index.ts";
import { isRealDate } from "../core/dates.ts";
import { parsePounds } from "../core/money.ts";
import { checkDuplicates, getRequest, type PaymentRequest } from "../domain/requests.ts";
import { getBooleanSetting, getIntegerSetting } from "../domain/settings.ts";
import {
  getReceipt,
  readReceiptBytes,
  type ExtractionDecision,
  type ExtractionStatus,
} from "./store.ts";
import { normaliseHeicReceipt } from "./normalise.ts";

/**
 * Versioned, fail-closed receipt extraction.
 *
 * OpenAI reads the document once into a strict evidence-bearing schema. Plain
 * application code then decides whether the result is eligible. The model is
 * never asked for a probability and never approves a payment request.
 */

export const RECEIPT_PROMPT_VERSION = "raise-receipt-v1";
export const DEFAULT_RECEIPT_MODEL = "gpt-5.6-luna";
/**
 * Receipt extraction runs at the model family's maximum reasoning level.
 * Keep this fixed rather than environment-overridable: a deployment variable
 * must not silently weaken receipt review quality.
 */
export const RECEIPT_REASONING_EFFORT = "max" as const;

const SUPPORTED_IMAGE_TYPES: ReadonlySet<string> = new Set(["image/jpeg", "image/png", "image/webp"]);
const PDF_TYPE = "application/pdf";

export const DOCUMENT_TYPES = [
  "receipt",
  "paid_invoice",
  "unpaid_invoice",
  "card_slip",
  "quotation",
  "other",
] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

export type ExtractedReceipt = {
  readonly documentType: DocumentType;
  readonly merchant: string | null;
  readonly transactionDate: string | null;
  readonly totalAmount: string | null;
  readonly currency: string | null;
  readonly description: string | null;
  readonly merchantEvidence: string | null;
  readonly dateEvidence: string | null;
  readonly totalEvidence: string | null;
  readonly currencyEvidence: string | null;
  readonly isReadable: boolean;
  readonly isAmbiguous: boolean;
  readonly ambiguityReasons: readonly string[];
};

export type ValidationCheck = {
  readonly code: string;
  readonly passed: boolean;
  readonly detail: string;
};

export type ExtractionValidation = {
  readonly eligible: boolean;
  readonly checks: readonly ValidationCheck[];
};

const RECEIPT_SCHEMA = {
  type: "object",
  properties: {
    documentType: { type: "string", enum: DOCUMENT_TYPES },
    merchant: { type: ["string", "null"] },
    transactionDate: { type: ["string", "null"], description: "YYYY-MM-DD, or null if not readable." },
    totalAmount: {
      type: ["string", "null"],
      description: "Exact printed total as digits with exactly two decimal places, no symbol or separators.",
    },
    currency: { type: ["string", "null"], description: "ISO 4217 code printed or unambiguously evidenced." },
    description: { type: ["string", "null"] },
    merchantEvidence: { type: ["string", "null"] },
    dateEvidence: { type: ["string", "null"] },
    totalEvidence: { type: ["string", "null"] },
    currencyEvidence: { type: ["string", "null"] },
    isReadable: { type: "boolean" },
    isAmbiguous: { type: "boolean" },
    ambiguityReasons: { type: "array", items: { type: "string" } },
  },
  required: [
    "documentType",
    "merchant",
    "transactionDate",
    "totalAmount",
    "currency",
    "description",
    "merchantEvidence",
    "dateEvidence",
    "totalEvidence",
    "currencyEvidence",
    "isReadable",
    "isAmbiguous",
    "ambiguityReasons",
  ],
  additionalProperties: false,
} as const;

const PROMPT = `Read this expense document into the supplied schema.

Evidence fields must be short exact text visibly present in the document, such as "TOTAL £24.50". Do not infer evidence and do not copy long passages.

Use totalAmount for the amount actually paid, not subtotal, VAT, cash tendered, change, balance due, or an amount you calculate. Preserve it as digits with exactly two decimal places. If the document has conflicting plausible totals or currencies, set isAmbiguous true and describe every conflict in ambiguityReasons.

A paid invoice must contain visible evidence that it was paid. An invoice without that evidence is unpaid_invoice. A card slip alone is card_slip, not a receipt. Use null for a field that is not visible or cannot be determined without guessing. Do not treat your own confidence as evidence.`;

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

/** Runtime validation remains mandatory even though Structured Outputs is strict. */
export function parseExtractionJson(json: string): ExtractedReceipt {
  const value = JSON.parse(json) as Record<string, unknown>;
  if (value === null || typeof value !== "object") throw new Error("Extraction output is not an object.");
  if (!(DOCUMENT_TYPES as readonly unknown[]).includes(value["documentType"])) {
    throw new Error("Extraction output has an invalid documentType.");
  }
  for (const key of [
    "merchant",
    "transactionDate",
    "totalAmount",
    "currency",
    "description",
    "merchantEvidence",
    "dateEvidence",
    "totalEvidence",
    "currencyEvidence",
  ]) {
    if (!isNullableString(value[key])) throw new Error(`Extraction output has an invalid ${key}.`);
  }
  if (typeof value["isReadable"] !== "boolean" || typeof value["isAmbiguous"] !== "boolean") {
    throw new Error("Extraction output has invalid readability fields.");
  }
  if (!Array.isArray(value["ambiguityReasons"]) || !value["ambiguityReasons"].every((item) => typeof item === "string")) {
    throw new Error("Extraction output has invalid ambiguityReasons.");
  }
  return value as ExtractedReceipt;
}

function nonEmpty(value: string | null): boolean {
  return value !== null && value.trim() !== "";
}

function dayNumber(date: string): number {
  return Math.floor(Date.parse(`${date}T00:00:00Z`) / 86_400_000);
}

function duplicateExtractedFields(db: Db, receiptId: number, extracted: ExtractedReceipt): boolean {
  if (!nonEmpty(extracted.merchant) || !nonEmpty(extracted.transactionDate) || !nonEmpty(extracted.totalAmount)) {
    return false;
  }
  const rows = db
    .prepare(`SELECT id, extracted_json AS extractedJson FROM receipts WHERE id != ? AND extraction_status = 'ok'`)
    .all(receiptId) as unknown as { id: number; extractedJson: string }[];
  const merchant = extracted.merchant!.trim().toLowerCase();
  for (const row of rows) {
    try {
      const other = parseExtractionJson(row.extractedJson);
      if (
        other.merchant?.trim().toLowerCase() === merchant &&
        other.transactionDate === extracted.transactionDate &&
        other.totalAmount === extracted.totalAmount &&
        other.currency?.trim().toUpperCase() === extracted.currency?.trim().toUpperCase()
      ) {
        return true;
      }
    } catch {
      // An old/malformed extraction cannot make a new one eligible or ineligible.
    }
  }
  return false;
}

export function validateExtraction(
  db: Db,
  receiptId: number,
  extracted: ExtractedReceipt,
  request: PaymentRequest | undefined,
  today = new Date().toISOString().slice(0, 10),
): ExtractionValidation {
  const checks: ValidationCheck[] = [];
  const add = (code: string, passed: boolean, detail: string): void => {
    checks.push({ code, passed, detail });
  };

  add("request_context", request !== undefined, request === undefined ? "Receipt is not linked to a request." : request.ref);
  add(
    "document_type",
    extracted.documentType === "receipt" || extracted.documentType === "paid_invoice",
    extracted.documentType,
  );
  add("merchant_present", nonEmpty(extracted.merchant), extracted.merchant ?? "missing");
  add("date_present", nonEmpty(extracted.transactionDate), extracted.transactionDate ?? "missing");
  add("amount_present", nonEmpty(extracted.totalAmount), extracted.totalAmount ?? "missing");
  add("currency_present", nonEmpty(extracted.currency), extracted.currency ?? "missing");

  let amountPence: number | undefined;
  try {
    if (extracted.totalAmount !== null) amountPence = parsePounds(extracted.totalAmount);
  } catch {
    // Recorded by amount_valid below.
  }
  add("amount_valid", amountPence !== undefined, extracted.totalAmount ?? "missing");
  add(
    "amount_matches_request",
    request !== undefined && amountPence !== undefined && amountPence === request.amountPence,
    request === undefined || amountPence === undefined ? "No comparable request amount." : `${amountPence}/${request.amountPence} pence`,
  );

  const currency = extracted.currency?.trim().toUpperCase();
  add("currency_allowed", currency === "GBP", currency ?? "missing");

  const validDate = extracted.transactionDate !== null && isRealDate(extracted.transactionDate);
  add("date_valid", validDate, extracted.transactionDate ?? "missing");
  add(
    "date_not_future",
    validDate && extracted.transactionDate! <= today,
    extracted.transactionDate ?? "missing",
  );
  const maxAgeDays = getIntegerSetting(db, "receipts.max_age_days");
  const requestDate = request?.submittedAt.slice(0, 10);
  const ageDays = validDate && requestDate !== undefined ? dayNumber(requestDate) - dayNumber(extracted.transactionDate!) : undefined;
  add(
    "date_related_to_request",
    ageDays !== undefined && ageDays >= 0 && ageDays <= maxAgeDays,
    ageDays === undefined ? "No comparable dates." : `${ageDays} day(s) before submission`,
  );

  add("merchant_evidence", nonEmpty(extracted.merchantEvidence), extracted.merchantEvidence ?? "missing");
  add("date_evidence", nonEmpty(extracted.dateEvidence), extracted.dateEvidence ?? "missing");
  add("total_evidence", nonEmpty(extracted.totalEvidence), extracted.totalEvidence ?? "missing");
  add("currency_evidence", nonEmpty(extracted.currencyEvidence), extracted.currencyEvidence ?? "missing");
  add("readable", extracted.isReadable, extracted.isReadable ? "readable" : "not readable");
  add(
    "unambiguous",
    !extracted.isAmbiguous && extracted.ambiguityReasons.length === 0,
    extracted.ambiguityReasons.join("; ") || "No ambiguity reported.",
  );

  const requestDuplicates =
    request === undefined
      ? []
      : checkDuplicates(db, {
          payeeId: request.payeeId,
          amountPence: request.amountPence,
          submittedAt: request.submittedAt,
          receiptSha256: request.receiptSha256,
          requesterName: request.requesterName,
          requesterEmail: request.requesterEmail,
          excludeRequestId: request.id,
        });
  const extractedDuplicate = duplicateExtractedFields(db, receiptId, extracted);
  add(
    "no_likely_duplicate",
    requestDuplicates.length === 0 && !extractedDuplicate,
    requestDuplicates.map((item) => item.reason).join("; ") || (extractedDuplicate ? "Merchant/date/amount/currency duplicate." : "No likely duplicate."),
  );

  return { eligible: checks.every((check) => check.passed), checks };
}

function linkedRequest(db: Db, receiptId: number, preferredRequestId?: number): PaymentRequest | undefined {
  if (preferredRequestId !== undefined) return getRequest(db, preferredRequestId);
  const receipt = getReceipt(db, receiptId);
  if (receipt?.requestId !== undefined) return getRequest(db, receipt.requestId);
  const row = db
    .prepare(`SELECT id FROM payment_requests WHERE receipt_id = ? ORDER BY id DESC LIMIT 1`)
    .get(receiptId) as { id: number } | undefined;
  return row === undefined ? undefined : getRequest(db, row.id);
}

function recordResult(
  db: Db,
  receiptId: number,
  fields: {
    status: ExtractionStatus;
    decision: ExtractionDecision | "failed" | "unsupported";
    model?: string;
    reasoningEffort?: string;
    json?: string;
    validationJson?: string;
    error?: string;
  },
): void {
  const at = nowIso();
  const receiptDecision: ExtractionDecision =
    fields.decision === "failed" || fields.decision === "unsupported" ? "manual_review" : fields.decision;
  transact(db, () => {
    db.prepare(
      `UPDATE receipts
          SET extraction_status = ?, extraction_model = ?, extracted_at = ?, extracted_json = ?,
              extraction_error = ?, extraction_prompt_version = ?, extraction_validation_json = ?,
              extraction_reasoning_effort = ?,
              extraction_decision = ?
        WHERE id = ?`,
    ).run(
      fields.status,
      fields.model ?? "",
      at,
      fields.json ?? "",
      fields.error ?? "",
      RECEIPT_PROMPT_VERSION,
      fields.validationJson ?? "",
      fields.reasoningEffort ?? "",
      receiptDecision,
      receiptId,
    );
    db.prepare(
      `INSERT INTO receipt_extraction_events
         (receipt_id, attempted_at, model, prompt_version, result_json, validation_json, decision, error, reasoning_effort)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      receiptId,
      at,
      fields.model ?? "",
      RECEIPT_PROMPT_VERSION,
      fields.json ?? "",
      fields.validationJson ?? "",
      fields.decision,
      fields.error ?? "",
      fields.reasoningEffort ?? "",
    );
  });
}

function inputContent(mediaType: string, filename: string, bytes: Buffer): OpenAI.Responses.ResponseInputContent[] {
  const base64 = bytes.toString("base64");
  if (mediaType === PDF_TYPE) {
    return [
      { type: "input_text", text: PROMPT },
      { type: "input_file", filename, file_data: `data:application/pdf;base64,${base64}` },
    ];
  }
  if (SUPPORTED_IMAGE_TYPES.has(mediaType)) {
    return [
      { type: "input_text", text: PROMPT },
      { type: "input_image", detail: "high", image_url: `data:${mediaType};base64,${base64}` },
    ];
  }
  throw new Error(`Unsupported media type for extraction: ${mediaType}`);
}

export function buildExtractionRequest(model: string, mediaType: string, filename: string, bytes: Buffer) {
  return {
    model,
    store: false,
    reasoning: { effort: RECEIPT_REASONING_EFFORT },
    max_output_tokens: 2_000,
    input: [{ role: "user" as const, content: inputContent(mediaType, filename, bytes) }],
    text: {
      format: {
        type: "json_schema" as const,
        name: "raise_receipt_extraction",
        strict: true,
        schema: RECEIPT_SCHEMA,
      },
    },
  };
}

async function requestExtraction(client: OpenAI, model: string, mediaType: string, filename: string, bytes: Buffer): Promise<ExtractedReceipt> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const response = await client.responses.create(buildExtractionRequest(model, mediaType, filename, bytes));
      if (response.status !== "completed" || response.output_text.trim() === "") {
        throw new Error(`OpenAI response was ${response.status} and contained no completed extraction.`);
      }
      return parseExtractionJson(response.output_text);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

/**
 * Extract and validate one stored receipt. Transport/malformed-output failures
 * get one retry; an ambiguous but valid answer is recorded immediately and is
 * never repeatedly sampled until it becomes convenient.
 */
export async function extractReceipt(db: Db, receiptId: number, requestId?: number): Promise<void> {
  const receipt = getReceipt(db, receiptId);
  if (receipt === undefined) throw new Error(`No such receipt ${receiptId}.`);

  const apiKey = process.env["OPENAI_API_KEY"]?.trim() ?? "";
  if (apiKey === "") {
    db.prepare(
      `UPDATE receipts SET extraction_status = 'not_attempted', extraction_decision = 'manual_review',
       extraction_error = 'OPENAI_API_KEY is not configured.' WHERE id = ?`,
    ).run(receiptId);
    return;
  }

  if (receipt.mediaType === "image/heic" || receipt.mediaType === "image/heif") {
    try {
      const derivativeId=await normaliseHeicReceipt(db,receiptId);
      await extractReceipt(db,derivativeId,requestId);
      db.prepare(`UPDATE receipts SET extraction_status=(SELECT extraction_status FROM receipts WHERE id=?),extraction_model=(SELECT extraction_model FROM receipts WHERE id=?),extraction_reasoning_effort=(SELECT extraction_reasoning_effort FROM receipts WHERE id=?),extracted_at=(SELECT extracted_at FROM receipts WHERE id=?),extracted_json=(SELECT extracted_json FROM receipts WHERE id=?),extraction_error=(SELECT extraction_error FROM receipts WHERE id=?),extraction_prompt_version=(SELECT extraction_prompt_version FROM receipts WHERE id=?),extraction_validation_json=(SELECT extraction_validation_json FROM receipts WHERE id=?),extraction_decision=(SELECT extraction_decision FROM receipts WHERE id=?) WHERE id=?`).run(derivativeId,derivativeId,derivativeId,derivativeId,derivativeId,derivativeId,derivativeId,derivativeId,derivativeId,receiptId);
    } catch(error) {
      recordResult(db,receiptId,{status:"failed",decision:"failed",error:error instanceof Error?error.message:String(error)});
    }
    return;
  }

  if (receipt.mediaType !== PDF_TYPE && !SUPPORTED_IMAGE_TYPES.has(receipt.mediaType)) {
    recordResult(db, receiptId, {
      status: "unsupported",
      decision: "unsupported",
      error: `OpenAI receipt extraction does not accept "${receipt.mediaType}"; review it manually.`,
    });
    return;
  }

  const model = process.env["OPENAI_RECEIPT_MODEL"]?.trim() || DEFAULT_RECEIPT_MODEL;
  try {
    const extracted = await requestExtraction(
      new OpenAI({ apiKey, maxRetries: 2, timeout: 60_000 }),
      model,
      receipt.mediaType,
      receipt.originalFilename,
      readReceiptBytes(db, receiptId),
    );
    const validation = validateExtraction(db, receiptId, extracted, linkedRequest(db, receiptId, requestId));
    const decision: ExtractionDecision = validation.eligible
      ? getBooleanSetting(db, "receipts.auto_accept_enabled")
        ? "auto_accepted"
        : "eligible"
      : "manual_review";
    recordResult(db, receiptId, {
      status: "ok",
      decision,
      model,
      reasoningEffort: RECEIPT_REASONING_EFFORT,
      json: JSON.stringify(extracted),
      validationJson: JSON.stringify(validation),
    });
  } catch (error) {
    recordResult(db, receiptId, {
      status: "failed",
      decision: "failed",
      model,
      reasoningEffort: RECEIPT_REASONING_EFFORT,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

import assert from "node:assert/strict";
import test, { after, before, describe } from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemoryDb, type Db } from "../src/db/index.ts";
import { CHAPTERS } from "../src/domain/chapters.ts";
import { getRequest, submitRequest } from "../src/domain/requests.ts";
import { seedSettings } from "../src/domain/settings.ts";
import { getReceipt, readReceiptBytes, storeReceipt } from "../src/receipts/store.ts";
import {
  buildExtractionRequest,
  DEFAULT_RECEIPT_MODEL,
  extractReceipt,
  parseExtractionJson,
  RECEIPT_REASONING_EFFORT,
  validateExtraction,
  type ExtractedReceipt,
} from "../src/receipts/extract.ts";
import { attachBrowserDerivative, isJpegBytes, normaliseHeicReceipt } from "../src/receipts/normalise.ts";

let tempDir: string;
let originalApiKey: string | undefined;

before(() => {
  tempDir = mkdtempSync(join(tmpdir(), "raise-receipts-extract-test-"));
  process.env["RAISE_RECEIPT_DIR"] = tempDir;
  originalApiKey = process.env["OPENAI_API_KEY"];
});

after(() => {
  delete process.env["RAISE_RECEIPT_DIR"];
  if (originalApiKey === undefined) delete process.env["OPENAI_API_KEY"];
  else process.env["OPENAI_API_KEY"] = originalApiKey;
  rmSync(tempDir, { recursive: true, force: true });
});

function setupDb(): Db {
  const db = openMemoryDb();
  const insert = db.prepare(
    `INSERT INTO chapters (id, name, aliases, status, is_national, notes) VALUES (?, ?, ?, ?, ?, ?)`,
  );
  for (const chapter of CHAPTERS) {
    insert.run(
      chapter.id,
      chapter.name,
      chapter.aliases.join(", "),
      chapter.status,
      chapter.isNational === true ? 1 : 0,
      chapter.notes ?? "",
    );
  }
  seedSettings(db);
  return db;
}

function insertReceipt(db: Db, mediaType = "image/jpeg", bytes=Buffer.from(`pretend receipt bytes ${Math.random()}`, "utf8")) {
  return storeReceipt(db, {
    bytes,
    filename: mediaType === "application/pdf" ? "receipt.pdf" : "receipt.jpg",
    mediaType,
    uploadedBy: "Test uploader",
  });
}

function validExtraction(overrides: Partial<ExtractedReceipt> = {}): ExtractedReceipt {
  return {
    documentType: "receipt",
    merchant: "Tesco",
    transactionDate: "2026-08-01",
    totalAmount: "19.99",
    currency: "GBP",
    description: "Event supplies",
    merchantEvidence: "TESCO",
    dateEvidence: "01/08/2026",
    totalEvidence: "TOTAL £19.99",
    currencyEvidence: "£19.99",
    isReadable: true,
    isAmbiguous: false,
    ambiguityReasons: [],
    ...overrides,
  };
}

describe("OpenAI request policy", () => {
  test("uses the model family's literal maximum reasoning effort", () => {
    assert.equal(RECEIPT_REASONING_EFFORT, "max");
    const request = buildExtractionRequest(DEFAULT_RECEIPT_MODEL, "image/jpeg", "receipt.jpg", Buffer.from("x"));
    assert.deepEqual(request.reasoning, { effort: "max" });
    assert.equal(request.store, false);
    assert.equal(request.text.format.strict, true);
  });
});

describe("strict structured output parsing", () => {
  test("accepts the complete evidence-bearing schema", () => {
    assert.deepEqual(parseExtractionJson(JSON.stringify(validExtraction())), validExtraction());
  });

  test("rejects missing, malformed and invented schema fields", () => {
    assert.throws(() => parseExtractionJson(JSON.stringify({ ...validExtraction(), isReadable: "yes" })), /readability/);
    const missing = { ...validExtraction() } as Record<string, unknown>;
    delete missing["totalEvidence"];
    assert.throws(() => parseExtractionJson(JSON.stringify(missing)), /totalEvidence/);
  });
});

describe("deterministic validation", () => {
  test("accepts only an exact amount, GBP, relevant date and visible evidence", () => {
    const db = setupDb();
    const stored = insertReceipt(db);
    const submitted = submitRequest(db, {
      chapterId: "durham",
      requesterName: "Alice",
      requesterEmail: "alice@example.org",
      amountPence: 1_999,
      purpose: "Event supplies",
      receiptId: stored.id,
      receiptSha256: stored.sha256,
      submittedAt: "2026-08-02T10:00:00.000Z",
    });
    const validation = validateExtraction(db, stored.id, validExtraction(), getRequest(db, submitted.id), "2026-08-11");
    assert.equal(validation.eligible, true);
    assert.equal(validation.checks.every((check) => check.passed), true);
  });

  test("fails closed on an amount mismatch or ambiguity", () => {
    const db = setupDb();
    const stored = insertReceipt(db);
    const submitted = submitRequest(db, {
      chapterId: "durham",
      requesterName: "Alice",
      amountPence: 1_999,
      purpose: "Event supplies",
      receiptId: stored.id,
      receiptSha256: stored.sha256,
      submittedAt: "2026-08-02T10:00:00.000Z",
    });
    const validation = validateExtraction(
      db,
      stored.id,
      validExtraction({ totalAmount: "29.99", totalEvidence: "TOTAL £29.99", isAmbiguous: true, ambiguityReasons: ["Two totals shown"] }),
      getRequest(db, submitted.id),
      "2026-08-11",
    );
    assert.equal(validation.eligible, false);
    assert.equal(validation.checks.find((check) => check.code === "amount_matches_request")?.passed, false);
    assert.equal(validation.checks.find((check) => check.code === "unambiguous")?.passed, false);
  });
});

describe("extractReceipt fail-closed paths", () => {
  test("a missing API key records manual review without throwing into upload", async () => {
    delete process.env["OPENAI_API_KEY"];
    const db = setupDb();
    const stored = insertReceipt(db);
    await assert.doesNotReject(() => extractReceipt(db, stored.id));
    const receipt = getReceipt(db, stored.id);
    assert.equal(receipt?.extractionStatus, "not_attempted");
    assert.equal(receipt?.extractionDecision, "manual_review");
    assert.match(receipt?.extractionError ?? "", /OPENAI_API_KEY/);
  });

  test("a corrupt HEIC keeps the original and records the real conversion failure", async () => {
    process.env["OPENAI_API_KEY"] = "sk-test-not-sent";
    const db = setupDb();
    const stored = insertReceipt(db, "image/heic",Buffer.concat([Buffer.alloc(8),Buffer.from("heic"),Buffer.from("corrupt")]));
    await extractReceipt(db, stored.id);
    const receipt = getReceipt(db, stored.id);
    assert.equal(receipt?.extractionStatus, "failed");
    assert.equal(receipt?.extractionDecision, "manual_review");
    assert.match(receipt?.extractionError??"",/prepare|convert|HEIC/i);
  });

  test("a browser JPEG derivative is linked while the HEIC remains the duplicate hash", () => {
    const db=setupDb();
    const originalBytes=Buffer.concat([Buffer.alloc(8),Buffer.from("heic"),Buffer.from("evidence")]);
    const stored=insertReceipt(db,"image/heic",originalBytes);
    const jpeg=Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oADAMBAAIAAwAAABB//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPxB//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPxB//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxB//9k=","base64");
    const derivativeId=attachBrowserDerivative(db,stored.id,jpeg);
    const original=getReceipt(db,stored.id);
    assert.equal(original?.sha256,stored.sha256);
    assert.notEqual(derivativeId,stored.id);
  });

  test("the server fallback converts a real HEIC and keeps the original evidence hash", async () => {
    const db = setupDb();
    const originalBytes = readFileSync("tests/fixtures/valid-tesco-receipt.heic");
    const stored = insertReceipt(db, "image/heic", originalBytes);
    const derivativeId = await normaliseHeicReceipt(db, stored.id);
    const original = getReceipt(db, stored.id);
    const derivative = getReceipt(db, derivativeId);
    const metadata = db.prepare(
      "SELECT conversion_location AS location, conversion_status AS status, derivative_width AS width, derivative_height AS height FROM receipts WHERE id = ?",
    ).get(stored.id) as { location: string; status: string; width: number; height: number };
    assert.equal(original?.sha256, stored.sha256);
    assert.ok(readReceiptBytes(db, stored.id).equals(originalBytes));
    assert.equal(derivative?.mediaType, "image/jpeg");
    assert.equal(isJpegBytes(readReceiptBytes(db, derivativeId)), true);
    assert.equal(metadata.location, "server");
    assert.equal(metadata.status, "ok");
    assert.equal(metadata.width, 400);
    assert.equal(metadata.height, 600);
    assert.doesNotThrow(() => buildExtractionRequest(DEFAULT_RECEIPT_MODEL, "image/jpeg", "receipt.jpg", readReceiptBytes(db, derivativeId)));
    db.close();
  });
});

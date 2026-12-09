import assert from "node:assert/strict";
import test, { afterEach, beforeEach, describe } from "node:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openMemoryDb, type Db } from "../src/db/index.ts";
import { CHAPTERS } from "../src/domain/chapters.ts";
import { seedSettings } from "../src/domain/settings.ts";
import { submitRequest } from "../src/domain/requests.ts";
import { getReceipt, listReceipts, readReceiptBytes, receiptBaseDir, storeReceipt } from "../src/receipts/store.ts";

/**
 * storeReceipt is content-addressed: this is exactly what makes the
 * duplicate guard's receipt-hash check (checkDuplicates in
 * ../src/domain/requests.ts) mean anything — a resubmitted claim usually
 * carries the same receipt file, so hashing it is what catches that even
 * when the payee name typed on the request differs.
 */

let tempDir: string;
let db: Db;

// A fresh temp directory and in-memory db per test, so file counts and row
// counts asserted below are never polluted by an earlier test in this file.
beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "raise-receipts-test-"));
  process.env["RAISE_RECEIPT_DIR"] = tempDir;
  db = openMemoryDb();
});

afterEach(() => {
  delete process.env["RAISE_RECEIPT_DIR"];
  rmSync(tempDir, { recursive: true, force: true });
});

/** Seeds chapters/settings and submits one real payment request, returning its id. */
function seedPaymentRequest(database: Db): number {
  for (const chapter of CHAPTERS) {
    database
      .prepare("INSERT INTO chapters (id, name, aliases, status, is_national, notes) VALUES (?, ?, '', ?, ?, '')")
      .run(chapter.id, chapter.name, chapter.status, chapter.isNational === true ? 1 : 0);
  }
  seedSettings(database);
  const { id } = submitRequest(database, {
    chapterId: CHAPTERS[0]!.id,
    requesterName: "Test Requester",
    amountPence: 1_000,
    purpose: "Test purpose",
  });
  return id;
}

function countFilesOnDisk(): number {
  let count = 0;
  for (const shard of readdirSync(tempDir)) {
    const shardPath = join(tempDir, shard);
    count += readdirSync(shardPath).length;
  }
  return count;
}

describe("storeReceipt", () => {
  test("storing the same bytes twice writes one file and one row; the second call is deduped", () => {
    const bytes = Buffer.from("a jpeg's worth of bytes, pretend", "utf8");

    const first = storeReceipt(db, { bytes, filename: "a.jpg", mediaType: "image/jpeg", uploadedBy: "Sam Patel" });
    assert.equal(first.deduped, false);

    // Different filename and uploader, identical bytes — the case that
    // matters: the same receipt photo re-uploaded, or attached to a second
    // request, under a different name.
    const second = storeReceipt(db, {
      bytes,
      filename: "b-renamed.jpg",
      mediaType: "image/jpeg",
      uploadedBy: "Alex Morgan",
    });

    assert.equal(second.deduped, true);
    assert.equal(second.id, first.id);
    assert.equal(second.sha256, first.sha256);

    assert.equal(listReceipts(db).length, 1, "no second row should exist");
    assert.equal(countFilesOnDisk(), 1, "no second file should be written");
  });

  test("different bytes produce two distinct rows and two distinct files", () => {
    const first = storeReceipt(db, {
      bytes: Buffer.from("receipt one", "utf8"),
      filename: "one.png",
      mediaType: "image/png",
      uploadedBy: "Sam Patel",
    });
    const second = storeReceipt(db, {
      bytes: Buffer.from("receipt two", "utf8"),
      filename: "two.png",
      mediaType: "image/png",
      uploadedBy: "Sam Patel",
    });

    assert.notEqual(first.id, second.id);
    assert.notEqual(first.sha256, second.sha256);
    assert.equal(listReceipts(db).length, 2);
    assert.equal(countFilesOnDisk(), 2);
  });

  test("records the uploader, size, media type and (optionally) the linked request", () => {
    const requestId = seedPaymentRequest(db);
    const bytes = Buffer.from("a pdf's worth of bytes, pretend", "utf8");
    const result = storeReceipt(db, {
      bytes,
      filename: "invoice.pdf",
      mediaType: "application/pdf",
      uploadedBy: "Sam Patel",
      requestId,
    });

    const receipt = getReceipt(db, result.id);
    assert.ok(receipt !== undefined);
    assert.equal(receipt?.originalFilename, "invoice.pdf");
    assert.equal(receipt?.mediaType, "application/pdf");
    assert.equal(receipt?.sizeBytes, bytes.length);
    assert.equal(receipt?.uploadedBy, "Sam Patel");
    assert.equal(receipt?.requestId, requestId);
    assert.equal(receipt?.extractionStatus, "not_attempted", "storeReceipt itself never runs extraction");
  });
});

describe("readReceiptBytes", () => {
  test("round-trips exactly what was stored", () => {
    const bytes = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x0d, 0x0a]);
    const result = storeReceipt(db, { bytes, filename: "raw.png", mediaType: "image/png", uploadedBy: "Sam Patel" });

    const readBack = readReceiptBytes(db, result.id);
    assert.ok(readBack.equals(bytes));
  });

  test("throws a clear error for an unknown receipt id", () => {
    assert.throws(() => readReceiptBytes(db, 999_999), /no such receipt/i);
  });
});

describe("stored_path stays inside the base directory", () => {
  test("a freshly stored receipt's stored_path resolves inside the configured base dir", () => {
    const result = storeReceipt(db, {
      bytes: Buffer.from("x", "utf8"),
      filename: "x.jpg",
      mediaType: "image/jpeg",
      uploadedBy: "Sam Patel",
    });
    const receipt = getReceipt(db, result.id);
    assert.ok(receipt !== undefined);
    const absolute = resolve(receipt!.storedPath);
    assert.ok(
      absolute.startsWith(resolve(receiptBaseDir()) + "/"),
      `stored_path ${absolute} escaped the base directory ${resolve(receiptBaseDir())}`,
    );
  });

  test("readReceiptBytes refuses a row whose stored_path has been tampered to point outside the base dir", () => {
    const result = storeReceipt(db, {
      bytes: Buffer.from("x", "utf8"),
      filename: "x.jpg",
      mediaType: "image/jpeg",
      uploadedBy: "Sam Patel",
    });

    // Simulate a corrupted/hand-edited row — readReceiptBytes must never
    // trust a caller- or row-supplied path outside the receipt store.
    db.prepare("UPDATE receipts SET stored_path = ? WHERE id = ?").run("../../etc/passwd", result.id);

    assert.throws(() => readReceiptBytes(db, result.id), /outside the receipt store/i);
  });
});

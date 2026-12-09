import { createRequire } from "node:module";
import type { Db } from "../db/index.ts";
import { getReceipt, readReceiptBytes, storeReceipt } from "./store.ts";

type ConvertHeic = (input: { readonly buffer: Buffer; readonly format: "JPEG"; readonly quality: number }) => Promise<Buffer>;
const require = createRequire(import.meta.url);
const convertHeic = require("heic-convert") as ConvertHeic;

export function isHeicBytes(bytes: Buffer): boolean {
  if (bytes.length < 12) return false;
  const brand = bytes.subarray(8, 12).toString("ascii");
  return ["heic", "heix", "hevc", "hevx", "mif1", "msf1"].includes(brand);
}

export function isJpegBytes(bytes: Buffer): boolean {
  return bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9;
}

export function jpegDimensions(bytes: Buffer): { width: number; height: number } | undefined {
  if (!isJpegBytes(bytes)) return undefined;
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1]!;
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
    }
    const length = bytes.readUInt16BE(offset + 2);
    if (length < 2) return undefined;
    offset += 2 + length;
  }
  return undefined;
}

export function attachBrowserDerivative(db: Db, originalId: number, bytes: Buffer): number {
  const original = getReceipt(db, originalId);
  if (original === undefined || !isHeicBytes(readReceiptBytes(db, originalId))) {
    throw new Error("The original upload is not a valid HEIC/HEIF file.");
  }
  const dimensions = jpegDimensions(bytes);
  if (
    dimensions === undefined ||
    dimensions.width < 1 ||
    dimensions.height < 1 ||
    dimensions.width > 20_000 ||
    dimensions.height > 20_000
  ) {
    throw new Error("The prepared JPEG is invalid or has unsafe dimensions.");
  }
  const derivative = storeReceipt(db, {
    bytes,
    filename: `${original.originalFilename}.jpg`,
    mediaType: "image/jpeg",
    uploadedBy: original.uploadedBy,
    ...(original.requestId !== undefined ? { requestId: original.requestId } : {}),
  });
  db.prepare(
    `UPDATE receipts
        SET derivative_receipt_id = ?, conversion_location = 'browser', conversion_status = 'ok',
            conversion_error = '', derivative_width = ?, derivative_height = ?
      WHERE id = ?`,
  ).run(derivative.id, dimensions.width, dimensions.height, originalId);
  db.prepare(`UPDATE receipts SET original_receipt_id = ? WHERE id = ?`).run(originalId, derivative.id);
  return derivative.id;
}

export async function normaliseHeicReceipt(db: Db, receiptId: number): Promise<number> {
  const receipt = getReceipt(db, receiptId);
  if (receipt === undefined) throw new Error(`No such receipt ${receiptId}.`);
  if (receipt.mediaType !== "image/heic" && receipt.mediaType !== "image/heif") return receiptId;

  const linked = db.prepare(`SELECT derivative_receipt_id AS id FROM receipts WHERE id = ?`).get(receiptId) as {
    id: number | null;
  };
  if (linked.id !== null) return linked.id;

  const original = readReceiptBytes(db, receiptId);
  if (!isHeicBytes(original)) {
    db.prepare(
      `UPDATE receipts SET conversion_status = 'failed', conversion_error = 'File signature is not HEIC/HEIF.' WHERE id = ?`,
    ).run(receiptId);
    throw new Error("The receipt file says it is HEIC, but its file signature does not match.");
  }

  try {
    const jpeg = Buffer.from(await convertHeic({ buffer: original, format: "JPEG", quality: 0.92 }));
    const derivativeId = attachBrowserDerivative(db, receiptId, jpeg);
    const dimensions = jpegDimensions(jpeg)!;
    db.prepare(
      `UPDATE receipts SET conversion_location = 'server', derivative_width = ?, derivative_height = ? WHERE id = ?`,
    ).run(dimensions.width, dimensions.height, receiptId);
    return derivativeId;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    db.prepare(
      `UPDATE receipts SET conversion_status = 'failed', conversion_location = 'server', conversion_error = ? WHERE id = ?`,
    ).run(message.slice(0, 1_000), receiptId);
    throw new Error(`We could not prepare this HEIC receipt. Try another copy or a JPEG: ${message}`);
  }
}

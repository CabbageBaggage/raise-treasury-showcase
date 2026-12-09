import type { Ctx, Route } from "../server.ts";
import { banner, esc, layout, table, TREASURER_NAV } from "../html.ts";
import { getRequest } from "../../domain/requests.ts";
import { ALLOWED_RECEIPT_MEDIA_TYPES, MAX_FILE_BYTES, parseMultipart } from "../../receipts/multipart.ts";
import {
  getReceipt,
  listReceipts,
  readReceiptBytes,
  storeReceipt,
  type Receipt,
  type ExtractionStatus,
  type StoreReceiptResult,
} from "../../receipts/store.ts";
import {
  extractReceipt,
  parseExtractionJson,
  type ExtractionValidation,
} from "../../receipts/extract.ts";

/**
 * Receipt upload, storage, and (best-effort) automatic field extraction.
 *
 * The file itself is untrusted content from a phone camera or a scan — it is
 * served back with a locked-down Content-Security-Policy and `inline`
 * disposition, and always read via the receipts table's own `stored_path`
 * (see readReceiptBytes in ../../receipts/store.ts), never a path built from
 * anything the request supplied.
 *
 * Extraction is a convenience, not authority to approve a payment request.
 * OpenAI produces a strict evidence-bearing record; deterministic checks make
 * it eligible or route it to review. The upload still works without an API
 * key.
 */

function pill(kind: "" | "ok" | "warn" | "bad", label: string): string {
  return `<span class="pill${kind === "" ? "" : ` ${kind}`}">${esc(label)}</span>`;
}

function extractionPill(receipt: Receipt): string {
  const status = receipt.extractionStatus;
  if (status === "ok" && receipt.extractionDecision === "auto_accepted") return pill("ok", "Auto-accepted");
  if (status === "ok" && receipt.extractionDecision === "eligible") return pill("ok", "Eligible — review pending");
  if (status === "ok") return pill("warn", "Manual review");
  if (status === "failed") return pill("bad", "Extraction failed");
  if (status === "unsupported") return pill("warn", "Type unsupported for extraction");
  return pill("", "Not attempted");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatAt(iso: string): string {
  return esc(iso.replace("T", " ").slice(0, 16));
}

function linkedRequestCell(ctx: Ctx, requestId: number | undefined): string {
  if (requestId === undefined) return `<span class="muted">—</span>`;
  const request = getRequest(ctx.db, requestId);
  const label = request === undefined ? `#${requestId}` : request.ref;
  return `<a href="/requests/${requestId}">${esc(label)}</a>`;
}

// ------------------------------------------------------------------- draft

/**
 * Render the extracted evidence and every failed deterministic check. Even an
 * auto-accepted receipt does not approve the associated payment request.
 */
function extractionDetail(receipt: Receipt): string {
  if (receipt.extractionStatus === "not_attempted") {
    return `<p class="muted">No <code>OPENAI_API_KEY</code> is configured, so this receipt is waiting for manual review.</p>`;
  }
  if (receipt.extractionStatus === "unsupported") {
    return `<p class="muted">${esc(receipt.extractionError)}</p>`;
  }
  if (receipt.extractionStatus === "failed") {
    return `<p><strong>Extraction failed:</strong> ${esc(receipt.extractionError)}</p>`;
  }

  try {
    const extracted = parseExtractionJson(receipt.extractedJson);
    const validation = JSON.parse(receipt.extractionValidationJson) as ExtractionValidation;
    const failed = validation.checks.filter((check) => !check.passed);
    return `
      <p><strong>What we found</strong></p>
      <ul>
        <li>Document: ${esc(extracted.documentType)}</li>
        <li>Merchant: ${esc(extracted.merchant ?? "(not legible)")}</li>
        <li>Date: ${esc(extracted.transactionDate ?? "(not legible)")}</li>
        <li>Amount: ${esc(extracted.totalAmount ?? "(not legible)")} ${esc(extracted.currency ?? "")}</li>
        <li>Description: ${esc(extracted.description ?? "(not legible)")}</li>
        ${extracted.ambiguityReasons.map((reason) => `<li>Ambiguity: ${esc(reason)}</li>`).join("")}
      </ul>
      ${
        failed.length === 0
          ? `<p>${pill("ok", receipt.extractionDecision === "auto_accepted" ? "All checks passed — automatically accepted" : "All checks passed — eligible, auto-accept remains off")}</p>`
          : `<p><strong>Manual review reasons:</strong></p><ul>${failed.map((check) => `<li>${esc(check.code)}: ${esc(check.detail)}</li>`).join("")}</ul>`
      }
      <details><summary>Technical details</summary><p>Model: ${esc(receipt.extractionModel)} · reasoning: ${esc(receipt.extractionReasoningEffort||"not recorded")} · prompt: ${esc(receipt.extractionPromptVersion)}</p><ul><li>Merchant evidence: ${esc(extracted.merchantEvidence??"none")}</li><li>Date evidence: ${esc(extracted.dateEvidence??"none")}</li><li>Amount evidence: ${esc(extracted.totalEvidence??"none")}</li><li>Currency evidence: ${esc(extracted.currencyEvidence??"none")}</li></ul></details>
    `;
  } catch {
    return `<p class="muted">Extraction completed but the draft JSON could not be read back.</p>`;
  }
}

function uploadResultNotice(ctx: Ctx, result: StoreReceiptResult): string {
  const dedupLine = result.deduped
    ? `<p><strong>This exact file was already on file</strong> as receipt #${result.id} — no second copy was stored. ` +
      `If you are attaching it to another payment request, check that it supports a different claim from the one ` +
      `already submitted (the duplicate guard on the request itself also checks this file's hash).</p>`
    : `<p>Stored as receipt #${result.id}.</p>`;

  const receipt = getReceipt(ctx.db, result.id);
  if (receipt === undefined) return banner("ok", dedupLine);

  return banner(result.deduped ? "warn" : "ok", `${dedupLine}${extractionDetail(receipt)}`);
}

// -------------------------------------------------------------------- list

function uploadForm(): string {
  const maxMb = Math.floor(MAX_FILE_BYTES / (1024 * 1024));
  return `
    <h2>Upload a receipt</h2>
    <p class="muted">
      Accepted: JPEG, PNG, WEBP, HEIC/HEIF or PDF, up to ${maxMb} MB. The app reads the merchant, date and amount
      for review. HEIC/HEIF is prepared automatically while the original remains the audit evidence.
    </p>
    <form method="post" action="/receipts/upload" enctype="multipart/form-data">
      <label for="file">Receipt file</label>
      <input type="file" id="file" name="file" required accept="${esc([...ALLOWED_RECEIPT_MEDIA_TYPES].join(","))}">

      <label for="requestId">Payment request ID (optional — link it from the request page later if you don't have one yet)</label>
      <input type="number" id="requestId" name="requestId" min="1" placeholder="e.g. 42">

      <div class="actions"><button type="submit">Upload</button></div>
    </form>
  `;
}

function listBody(ctx: Ctx, notice?: string): string {
  const receipts = listReceipts(ctx.db);
  const rows = receipts.map((receipt) => [
    `<a href="/receipts/${receipt.id}/file">${esc(receipt.originalFilename)}</a>`,
    esc(receipt.mediaType),
    esc(formatBytes(receipt.sizeBytes)),
    linkedRequestCell(ctx, receipt.requestId),
    extractionPill(receipt),
    `${formatAt(receipt.uploadedAt)}${receipt.uploadedBy !== "" ? ` <span class="muted">(${esc(receipt.uploadedBy)})</span>` : ""}`,
    `<form method="post" action="/receipts/${receipt.id}/extract"><button type="submit" class="secondary">Re-run extraction</button></form>`,
  ]);

  return `
    ${notice ?? ""}
    ${uploadForm()}
    <h2>Uploaded receipts</h2>
    ${table(["File", "Type", "Size", "Linked request", "Extraction", "Uploaded", ""], rows)}
  `;
}

function renderList(ctx: Ctx, notice?: string, status = 200): void {
  ctx.html(
    layout({ title: "Receipts", nav: TREASURER_NAV, active: "/receipts", body: listBody(ctx, notice) }),
    status,
  );
}

// ---------------------------------------------------------------- upload

async function handleUpload(ctx: Ctx): Promise<void> {
  let parsed: Awaited<ReturnType<typeof parseMultipart>>;
  try {
    parsed = await parseMultipart(ctx.req);
    ctx.validateCsrf(parsed.fields);
  } catch (error) {
    renderList(ctx, banner("bad", `<p><strong>Upload failed.</strong> Nothing was saved.</p><p>${esc(error instanceof Error ? error.message : String(error))}</p>`), 400);
    return;
  }

  const file = parsed.files.find((candidate) => candidate.fieldName === "file") ?? parsed.files[0];
  if (file === undefined) {
    renderList(ctx, banner("bad", `<p>No file was uploaded.</p>`), 400);
    return;
  }

  const uploadedBy = ctx.actor ?? "";
  if (uploadedBy === "") {
    renderList(ctx, banner("bad", `<p>Your name is required, so it's recorded against the upload.</p>`), 400);
    return;
  }
  const recent = ctx.db.prepare(
    "SELECT COUNT(*) AS count FROM receipts WHERE uploaded_by=? AND julianday(uploaded_at)>=julianday('now','-1 hour')",
  ).get(uploadedBy) as { count: number };
  if (recent.count >= 10) {
    renderList(ctx, banner("bad", `<p>Upload limit reached for this account. Wait an hour before running more receipt extraction.</p>`), 429);
    return;
  }

  const requestIdRaw = (parsed.fields["requestId"] ?? "").trim();
  let requestId: number | undefined;
  if (requestIdRaw !== "") {
    const parsedId = Number(requestIdRaw);
    if (!Number.isInteger(parsedId) || parsedId <= 0) {
      renderList(ctx, banner("bad", `<p>"${esc(requestIdRaw)}" is not a valid payment request ID.</p>`), 400);
      return;
    }
    if (getRequest(ctx.db, parsedId) === undefined) {
      renderList(ctx, banner("bad", `<p>No payment request #${parsedId}.</p>`), 400);
      return;
    }
    requestId = parsedId;
  }

  try {
    const result = storeReceipt(ctx.db, {
      bytes: file.bytes,
      filename: file.filename,
      mediaType: file.mediaType,
      uploadedBy,
      ...(requestId !== undefined ? { requestId } : {}),
    });

    // Extraction never throws into this path — see extract.ts. A failure (or
    // a missing API key) is recorded on the row and shown, not raised here.
    await extractReceipt(ctx.db, result.id, requestId);

    renderList(ctx, uploadResultNotice(ctx, result));
  } catch (error) {
    renderList(ctx, banner("bad", `<p><strong>Upload failed.</strong> Nothing was saved.</p><p>${esc(error instanceof Error ? error.message : String(error))}</p>`), 400);
  }
}

async function handleReExtract(ctx: Ctx): Promise<void> {
  const id = Number(ctx.params["id"]);
  if (!Number.isInteger(id) || id <= 0 || getReceipt(ctx.db, id) === undefined) {
    renderList(ctx, banner("bad", `<p>No such receipt.</p>`), 404);
    return;
  }
  await ctx.form();
  await extractReceipt(ctx.db, id);
  ctx.redirect("/receipts");
}

// ------------------------------------------------------------------- file

function handleFile(ctx: Ctx): void {
  const id = Number(ctx.params["id"]);
  if (!Number.isInteger(id) || id <= 0) {
    ctx.text("Not found.", 404);
    return;
  }
  const receipt = getReceipt(ctx.db, id);
  if (receipt === undefined) {
    ctx.text("Not found.", 404);
    return;
  }

  let bytes: Buffer;
  try {
    // Always via the DB row's own stored_path — never a caller-supplied path.
    bytes = readReceiptBytes(ctx.db, id);
  } catch (error) {
    ctx.text(`Receipt file could not be read: ${error instanceof Error ? error.message : String(error)}`, 404);
    return;
  }

  ctx.res.writeHead(200, {
    "content-type": receipt.mediaType,
    "content-disposition": `${receipt.mediaType === "application/pdf" ? "attachment" : "inline"}; filename="receipt-${id}.${receipt.mediaType === "application/pdf" ? "pdf" : "img"}"`,
    "content-security-policy": "sandbox; default-src 'none'",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  ctx.res.end(bytes);
}

// ---------------------------------------------------------------- routes

export const receiptsRoutes: readonly Route[] = [
  { method: "GET", path: "/receipts", access: "treasurer", handle: (ctx) => renderList(ctx) },
  { method: "GET", path: "/receipts/:id/file", access: "treasurer", handle: (ctx) => handleFile(ctx) },
  { method: "POST", path: "/receipts/upload", access: "treasurer", handle: (ctx) => handleUpload(ctx) },
  { method: "POST", path: "/receipts/:id/extract", access: "treasurer", handle: (ctx) => handleReExtract(ctx) },
];

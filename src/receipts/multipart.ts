import type { IncomingMessage } from "node:http";

/**
 * A zero-dependency multipart/form-data parser.
 *
 * `Ctx.form()` in ../web/server.ts only understands
 * `application/x-www-form-urlencoded` bodies, so a receipt upload reads the raw
 * request stream itself, here, rather than going through `ctx.form()`.
 *
 * The body is accumulated as Buffer chunks (never round-tripped through a
 * string, which would corrupt binary file content) and concatenated once,
 * so we buffer the bytes exactly one time rather than the two-or-more passes
 * a naive "read as text, then re-encode" approach would need. A hard total
 * size ceiling aborts the read early for a hostile/oversized body instead of
 * holding an unbounded buffer in memory.
 */

export type ParsedFile = {
  readonly fieldName: string;
  readonly filename: string;
  readonly mediaType: string;
  readonly bytes: Buffer;
};

export type ParsedMultipart = {
  readonly fields: Record<string, string>;
  readonly files: ParsedFile[];
};

export type MultipartOptions = {
  readonly allowedMediaTypes?: ReadonlySet<string>;
  /**
   * Allowed media types whose payload is text rather than a binary format.
   * Text has no magic number, so these are checked by `assertTextContent`
   * instead of against a file signature; everything else keeps the strict
   * signature match. Types listed here must also appear in
   * `allowedMediaTypes` — this set only chooses how a file is validated,
   * never whether it is accepted.
   */
  readonly textMediaTypes?: ReadonlySet<string>;
  readonly maxFileBytes?: number;
  readonly maxFiles?: number;
};

const NO_MEDIA_TYPES: ReadonlySet<string> = new Set();

/** Per-file cap. A receipt photo or PDF has no business being bigger than this. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;

/** Hard ceiling on the whole request body, enforced while streaming. */
const MAX_TOTAL_BODY_BYTES = MAX_FILE_BYTES + 2 * 1024 * 1024;

export const ALLOWED_RECEIPT_MEDIA_TYPES: ReadonlySet<string> = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif",
  "application/pdf",
]);

/** Read a multipart/form-data body off an IncomingMessage and parse it. */
export async function parseMultipart(req: IncomingMessage, options: MultipartOptions = {}): Promise<ParsedMultipart> {
  const contentType = req.headers["content-type"] ?? "";
  const boundary = extractBoundary(contentType);

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    total += buffer.length;
    if (total > MAX_TOTAL_BODY_BYTES) {
      throw new Error(`Upload body exceeds the ${MAX_TOTAL_BODY_BYTES}-byte limit.`);
    }
    chunks.push(buffer);
  }

  return parseMultipartBody(Buffer.concat(chunks), boundary, options);
}

/**
 * Pure parse of an already-read body Buffer against a known boundary. Split
 * out from `parseMultipart` so tests can exercise it directly with a
 * hand-built body instead of a real socket.
 */
export function parseMultipartBody(body: Buffer, boundary: string, options: MultipartOptions = {}): ParsedMultipart {
  const fields: Record<string, string> = {};
  const files: ParsedFile[] = [];
  const allowedMediaTypes = options.allowedMediaTypes ?? ALLOWED_RECEIPT_MEDIA_TYPES;
  const textMediaTypes = options.textMediaTypes ?? NO_MEDIA_TYPES;
  const maxFileBytes = options.maxFileBytes ?? MAX_FILE_BYTES;
  const maxFiles = options.maxFiles ?? 1;

  for (const segment of splitParts(body, boundary)) {
    const { headers, content } = parsePart(segment);
    const disposition = headers["content-disposition"];
    if (disposition === undefined) continue;

    const params = parseDispositionParams(disposition);
    const fieldName = params["name"] ?? "";
    const filename = params["filename"];

    if (filename === undefined) {
      if (Object.keys(fields).length >= 100) throw new Error("Upload form has too many fields.");
      if (fieldName.length > 100 || content.length > 10_000) throw new Error("An upload form field is too long.");
      fields[fieldName] = content.toString("utf8");
      continue;
    }
    if (filename === "") continue; // an <input type=file> submitted with nothing chosen
    if (filename.length > 255) throw new Error("Uploaded filename is too long.");
    if (files.length >= maxFiles) throw new Error(`Upload contains more than the allowed ${maxFiles} file(s).`);

    const mediaType = (headers["content-type"] ?? "application/octet-stream").split(";")[0]!.trim().toLowerCase();

    if (content.length > maxFileBytes) {
      throw new Error(`"${filename}" is ${content.length} bytes, over the ${maxFileBytes}-byte per-file limit.`);
    }
    if (!allowedMediaTypes.has(mediaType)) {
      throw new Error(
        `"${filename}" has type "${mediaType}", which is not accepted. Allowed: ${[...allowedMediaTypes].join(", ")}.`,
      );
    }
    if (textMediaTypes.has(mediaType)) assertTextContent(content, filename, mediaType);
    else assertDeclaredSignature(content, filename, mediaType);

    files.push({ fieldName, filename, mediaType, bytes: Buffer.from(content) });
  }

  return { fields, files };
}

/**
 * The strict check for a binary upload: the declared media type must be the
 * one the bytes actually are. HEIC and HEIF share a signature, so either
 * label is accepted for it; every other mismatch is refused.
 */
function assertDeclaredSignature(content: Buffer, filename: string, mediaType: string): void {
  const detected = detectedReceiptMediaType(content);
  const heicMatch = detected === "image/heic" && (mediaType === "image/heic" || mediaType === "image/heif");
  if (detected === undefined || (detected !== mediaType && !heicMatch)) {
    if (detected === "image/heic") {
      throw new Error(`"${filename}" is a HEIC/HEIF file but was labelled "${mediaType}". Choose the original file again.`);
    }
    throw new Error(`"${filename}" was labelled "${mediaType}" but its file signature does not match.`);
  }
}

/**
 * The equivalent check for a text upload — a CSV export, say. Text carries no
 * magic number, so `assertDeclaredSignature` would reject every one of them;
 * the fail-closed check runs the other way round instead. The bytes must NOT
 * be a recognised binary format wearing a text label, must contain no NUL
 * bytes, and must decode as UTF-8 — so a PNG, a PDF or an .xlsx chosen by
 * mistake is still refused, and `bytes.toString("utf8")` downstream can never
 * silently produce a file full of replacement characters.
 */
function assertTextContent(content: Buffer, filename: string, mediaType: string): void {
  if (content.length === 0) throw new Error(`"${filename}" is empty.`);

  const binarySignature = detectedReceiptMediaType(content);
  if (binarySignature !== undefined) {
    throw new Error(
      `"${filename}" was labelled "${mediaType}" but its file signature says it is ${binarySignature}. ` +
        "Export the data as CSV and choose that file instead.",
    );
  }
  if (content.includes(0x00)) {
    throw new Error(
      `"${filename}" contains binary (NUL) bytes, so it is not the plain-text export this page reads. ` +
        "A spreadsheet saved as .xlsx or .numbers has to be exported as CSV first.",
    );
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(content);
  } catch {
    throw new Error(`"${filename}" is not valid UTF-8 text, so it cannot be read as a CSV export. Re-export it as UTF-8 CSV.`);
  }
}

function looksLikeHeic(bytes:Buffer):boolean{if(bytes.length<12)return false;return ["heic","heix","hevc","hevx","mif1","msf1"].includes(bytes.subarray(8,12).toString("ascii"));}

export function detectedReceiptMediaType(bytes: Buffer): string | undefined {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]))) return "image/png";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (looksLikeHeic(bytes)) return "image/heic";
  if (bytes.length >= 5 && bytes.subarray(0, 5).toString("ascii") === "%PDF-") return "application/pdf";
  return undefined;
}

// -------------------------------------------------------------- boundary

function extractBoundary(contentTypeHeader: string): string {
  if (!/^\s*multipart\/form-data/i.test(contentTypeHeader)) {
    throw new Error(`Expected a multipart/form-data request; got Content-Type "${contentTypeHeader}".`);
  }
  const match = /boundary=(?:"([^"]*)"|([^;]+))/i.exec(contentTypeHeader);
  if (match === null) {
    throw new Error("Multipart Content-Type header has no boundary parameter.");
  }
  const boundary = (match[1] ?? match[2] ?? "").trim();
  if (boundary === "") {
    throw new Error("Multipart Content-Type header has an empty boundary parameter.");
  }
  return boundary;
}

// ----------------------------------------------------------------- split

const CRLF = Buffer.from("\r\n");

/**
 * Split the body into raw part segments (headers + content, CRLF-trimmed) on
 * a boundary of the form `--<boundary>`. The RFC 2046 closing boundary is
 * `--<boundary>--`; because it shares the `--<boundary>` prefix it is always
 * found by the same search and only ever used as the *end* marker of the
 * final part, never as the start of a segment, so it needs no special case.
 */
function splitParts(body: Buffer, boundary: string): Buffer[] {
  const delimiter = Buffer.from(`--${boundary}`);
  const indices: number[] = [];
  let from = 0;
  for (;;) {
    const index = body.indexOf(delimiter, from);
    if (index === -1) break;
    indices.push(index);
    from = index + delimiter.length;
  }

  if (indices.length < 2) {
    throw new Error("Multipart body has no boundary delimiters — is this really a multipart/form-data body?");
  }

  // The last delimiter must be the RFC 2046 closing one, `--<boundary>--`.
  // Without this check a body cut short mid-upload still parses: the truncated
  // final part is silently dropped because the loop below only ever uses the
  // last index as an end marker. The uploader would be told their receipt was
  // saved when it was not, and in this system a missing receipt is a refused
  // reimbursement — so a short body has to fail loudly.
  const lastIndex = indices[indices.length - 1]!;
  const terminator = body.subarray(lastIndex + delimiter.length, lastIndex + delimiter.length + 2);
  if (!terminator.equals(Buffer.from("--"))) {
    throw new Error(
      "Upload was cut short: the multipart body ends without its closing boundary, " +
        "so at least one part is incomplete. Nothing has been saved — please try the upload again.",
    );
  }

  const parts: Buffer[] = [];
  for (let i = 0; i < indices.length - 1; i += 1) {
    const start = indices[i]! + delimiter.length;
    const end = indices[i + 1]!;
    let segment = body.subarray(start, end);
    if (segment.subarray(0, 2).equals(CRLF)) segment = segment.subarray(2);
    if (segment.subarray(-2).equals(CRLF)) segment = segment.subarray(0, -2);
    parts.push(segment);
  }
  return parts;
}

function parsePart(segment: Buffer): { headers: Record<string, string>; content: Buffer } {
  const separator = Buffer.from("\r\n\r\n");
  const headerEnd = segment.indexOf(separator);
  if (headerEnd === -1) {
    throw new Error("Malformed multipart part: no blank line between headers and content.");
  }

  const headers: Record<string, string> = {};
  for (const line of segment.subarray(0, headerEnd).toString("latin1").split("\r\n")) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }

  return { headers, content: segment.subarray(headerEnd + separator.length) };
}

/**
 * Parse `Content-Disposition: form-data; name="..."; filename="..."`
 * parameters. Handles a quoted value containing an escaped quote (`\"`) or a
 * bare semicolon — a naive `split(";")` would break on either, and receipt
 * filenames from phone cameras and scanner apps carry both.
 */
function parseDispositionParams(value: string): Record<string, string> {
  const params: Record<string, string> = {};
  const firstSemicolon = value.indexOf(";");
  let rest = firstSemicolon === -1 ? "" : value.slice(firstSemicolon + 1);

  while (rest.length > 0) {
    rest = rest.replace(/^\s+/, "");
    const eq = rest.indexOf("=");
    if (eq === -1) break;
    const key = rest.slice(0, eq).trim().toLowerCase();
    rest = rest.slice(eq + 1);

    if (rest.startsWith('"')) {
      let out = "";
      let j = 1;
      while (j < rest.length) {
        const ch = rest.charAt(j);
        if (ch === "\\" && j + 1 < rest.length) {
          out += rest.charAt(j + 1);
          j += 2;
          continue;
        }
        if (ch === '"') {
          j += 1;
          break;
        }
        out += ch;
        j += 1;
      }
      params[key] = out;
      rest = rest.slice(j);
      const semi = rest.indexOf(";");
      rest = semi === -1 ? "" : rest.slice(semi + 1);
    } else {
      const semi = rest.indexOf(";");
      params[key] = (semi === -1 ? rest : rest.slice(0, semi)).trim();
      rest = semi === -1 ? "" : rest.slice(semi + 1);
    }
  }

  return params;
}

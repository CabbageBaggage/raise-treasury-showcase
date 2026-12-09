import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import { MAX_FILE_BYTES, parseMultipart, parseMultipartBody } from "../src/receipts/multipart.ts";

const BOUNDARY = "----RaiseTestBoundary1a2b3c";

type PartSpec = { readonly headers: readonly string[]; readonly content: Buffer };

function field(name: string, value: string): PartSpec {
  return { headers: [`Content-Disposition: form-data; name="${name}"`], content: Buffer.from(value, "utf8") };
}

function file(fieldName: string, filename: string, mediaType: string, content: Buffer): PartSpec {
  const escapedFilename = filename.replace(/([\\"])/g, "\\$1");
  return {
    headers: [
      `Content-Disposition: form-data; name="${fieldName}"; filename="${escapedFilename}"`,
      `Content-Type: ${mediaType}`,
    ],
    content,
  };
}

/** Builds an RFC 2046-shaped multipart body — the same shape a browser sends. */
function buildBody(boundary: string, parts: readonly PartSpec[]): Buffer {
  const pieces: Buffer[] = [];
  for (const part of parts) {
    pieces.push(Buffer.from(`--${boundary}\r\n${part.headers.join("\r\n")}\r\n\r\n`, "latin1"));
    pieces.push(part.content);
    pieces.push(Buffer.from("\r\n", "latin1"));
  }
  pieces.push(Buffer.from(`--${boundary}--\r\n`, "latin1"));
  return Buffer.concat(pieces);
}

function mockReq(body: Buffer, contentType: string): IncomingMessage {
  const stream = Readable.from([body]);
  return Object.assign(stream, { headers: { "content-type": contentType } }) as unknown as IncomingMessage;
}

describe("parseMultipartBody", () => {
  test("parses two fields and one file, including binary bytes containing raw CR/LF", () => {
    // Deliberately includes 0x0d/0x0a bytes inside the "binary" content, so a
    // parser that is fooled by a bare CR or LF (rather than matching the full
    // boundary delimiter) would split content early.
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x0d, 0x0a, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

    const body = buildBody(BOUNDARY, [
      field("chapterId", "cambridge"),
      field("purpose", "Stationery for the launch event"),
      file("file", "receipt.jpg", "image/jpeg", jpegBytes),
    ]);

    const result = parseMultipartBody(body, BOUNDARY);

    assert.equal(result.fields["chapterId"], "cambridge");
    assert.equal(result.fields["purpose"], "Stationery for the launch event");
    assert.equal(result.files.length, 1);
    const uploaded = result.files[0]!;
    assert.equal(uploaded.fieldName, "file");
    assert.equal(uploaded.filename, "receipt.jpg");
    assert.equal(uploaded.mediaType, "image/jpeg");
    assert.ok(uploaded.bytes.equals(jpegBytes), "file bytes must round-trip exactly, CRLF bytes included");
  });

  test("handles a filename containing both a quote and a semicolon", () => {
    const content = Buffer.from("%PDF-1.4 fake receipt content", "utf8");
    const tricky = 'My "Great"; Receipt.pdf';
    const body = buildBody(BOUNDARY, [file("file", tricky, "application/pdf", content)]);

    const result = parseMultipartBody(body, BOUNDARY);

    assert.equal(result.files.length, 1);
    assert.equal(result.files[0]?.filename, tricky);
  });

  test("rejects a file over the 10 MB per-file cap", () => {
    const oversized = Buffer.alloc(MAX_FILE_BYTES + 1, 1);
    const body = buildBody(BOUNDARY, [file("file", "huge.png", "image/png", oversized)]);

    assert.throws(() => parseMultipartBody(body, BOUNDARY), /over the .*limit/i);
  });

  test("rejects an unexpected second file", () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]);
    const body = buildBody(BOUNDARY, [
      file("file", "first.jpg", "image/jpeg", jpeg),
      file("file", "second.jpg", "image/jpeg", jpeg),
    ]);
    assert.throws(() => parseMultipartBody(body, BOUNDARY), /more than the allowed 1 file/i);
  });

  test("rejects a disallowed media type", () => {
    const body = buildBody(BOUNDARY, [file("file", "notes.txt", "text/plain", Buffer.from("hello", "utf8"))]);

    assert.throws(() => parseMultipartBody(body, BOUNDARY), /not accepted/i);
  });

  test("rejects MIME and file-signature disagreement for HEIC", () => {
    const body = buildBody(BOUNDARY, [file("file", "receipt.heic", "image/heic", Buffer.from("this is really plain text"))]);
    assert.throws(() => parseMultipartBody(body, BOUNDARY), /signature does not match/i);

    const heicBytes = Buffer.concat([Buffer.alloc(8), Buffer.from("heic"), Buffer.from("valid enough for signature detection")]);
    const disguised = buildBody(BOUNDARY, [file("file", "receipt.jpg", "image/jpeg", heicBytes)]);
    assert.throws(() => parseMultipartBody(disguised, BOUNDARY), /HEIC\/HEIF file but was labelled/i);
  });

  test("checks the declared signature for every accepted non-HEIC format", () => {
    for (const [filename, mediaType] of [
      ["receipt.jpg", "image/jpeg"],
      ["receipt.png", "image/png"],
      ["receipt.webp", "image/webp"],
      ["receipt.pdf", "application/pdf"],
    ] as const) {
      const body = buildBody(BOUNDARY, [file("file", filename, mediaType, Buffer.from("not the declared file", "utf8"))]);
      assert.throws(() => parseMultipartBody(body, BOUNDARY), /signature does not match/i, filename);
    }
  });

  // A platform pseudonymous CSV export has no magic number, so the binary
  // signature check must not be applied to it — before this, every attempt to
  // import a fundraiser export from the portal was refused with "its file
  // signature does not match" and nothing could ever be imported.
  describe("text uploads", () => {
    const CSV_TYPES: ReadonlySet<string> = new Set([
      "text/csv",
      "text/plain",
      "application/csv",
      "application/vnd.ms-excel",
      "application/octet-stream",
    ]);
    const options = { allowedMediaTypes: CSV_TYPES, textMediaTypes: CSV_TYPES, maxFiles: 4 };
    const csv = Buffer.from("id,createdAt,charity\n01ABC,1745000000,AMF\n", "utf8");

    test("accepts a CSV under every media type a browser labels one with", () => {
      for (const mediaType of CSV_TYPES) {
        const body = buildBody(BOUNDARY, [file("platformFiles", "durham.csv", mediaType, csv)]);
        const result = parseMultipartBody(body, BOUNDARY, options);
        assert.equal(result.files.length, 1, mediaType);
        assert.equal(result.files[0]?.bytes.toString("utf8"), csv.toString("utf8"), mediaType);
      }
    });

    test("accepts several exports in one submission, as the form's multiple input sends", () => {
      const body = buildBody(BOUNDARY, [
        file("platformFiles", "durham.csv", "text/csv", csv),
        file("platformFiles", "edinburgh.csv", "text/csv", csv),
        file("platformFiles", "ucl.csv", "text/csv", csv),
      ]);
      const result = parseMultipartBody(body, BOUNDARY, options);
      assert.deepEqual(result.files.map((f) => f.filename), ["durham.csv", "edinburgh.csv", "ucl.csv"]);
    });

    test("still refuses a binary file wearing a CSV label", () => {
      const png = Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]), Buffer.from("PNGDATA")]);
      const body = buildBody(BOUNDARY, [file("platformFiles", "export.csv", "text/csv", png)]);
      assert.throws(() => parseMultipartBody(body, BOUNDARY, options), /signature says it is image\/png/i);

      const pdf = Buffer.from("%PDF-1.7 not a spreadsheet", "utf8");
      const pdfBody = buildBody(BOUNDARY, [file("platformFiles", "export.csv", "application/octet-stream", pdf)]);
      assert.throws(() => parseMultipartBody(pdfBody, BOUNDARY, options), /signature says it is application\/pdf/i);
    });

    test("refuses NUL bytes and invalid UTF-8, which an .xlsx or a mis-encoded export carries", () => {
      const xlsxish = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0x41, 0x42]);
      const nulBody = buildBody(BOUNDARY, [file("platformFiles", "export.csv", "application/vnd.ms-excel", xlsxish)]);
      assert.throws(() => parseMultipartBody(nulBody, BOUNDARY, options), /NUL/);

      const latin1 = Buffer.from([0x69, 0x64, 0x2c, 0xa3, 0x35, 0x30]);
      const latin1Body = buildBody(BOUNDARY, [file("platformFiles", "export.csv", "text/csv", latin1)]);
      assert.throws(() => parseMultipartBody(latin1Body, BOUNDARY, options), /valid UTF-8/i);
    });

    test("refuses an empty file rather than importing nothing silently", () => {
      const body = buildBody(BOUNDARY, [file("platformFiles", "export.csv", "text/csv", Buffer.alloc(0))]);
      assert.throws(() => parseMultipartBody(body, BOUNDARY, options), /is empty/i);
    });

    test("a media type not listed as text keeps the strict signature check", () => {
      const body = buildBody(BOUNDARY, [file("file", "receipt.png", "image/png", Buffer.from("plain text", "utf8"))]);
      assert.throws(
        () => parseMultipartBody(body, BOUNDARY, { allowedMediaTypes: new Set(["image/png"]), textMediaTypes: CSV_TYPES }),
        /signature does not match/i,
      );
    });
  });

  test("throws when the body contains none of the given boundary's delimiters", () => {
    const body = Buffer.from("this body was never multipart-encoded at all", "utf8");
    assert.throws(() => parseMultipartBody(body, BOUNDARY), /boundary/i);
  });
});

describe("parseMultipart (streaming entry point)", () => {
  test("reads the body off an IncomingMessage-shaped stream and parses it", async () => {
    const content = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), Buffer.from("valid")]);
    const body = buildBody(BOUNDARY, [field("uploadedBy", "Sam Patel"), file("file", "receipt.webp", "image/webp", content)]);

    const result = await parseMultipart(mockReq(body, `multipart/form-data; boundary=${BOUNDARY}`));

    assert.equal(result.fields["uploadedBy"], "Sam Patel");
    assert.equal(result.files.length, 1);
    assert.ok(result.files[0]?.bytes.equals(content));
  });

  test("a quoted boundary parameter is also accepted", async () => {
    const body = buildBody(BOUNDARY, [field("a", "b")]);
    const result = await parseMultipart(mockReq(body, `multipart/form-data; boundary="${BOUNDARY}"`));
    assert.equal(result.fields["a"], "b");
  });

  test("throws when the Content-Type header has no boundary parameter at all", async () => {
    await assert.rejects(
      () => parseMultipart(mockReq(Buffer.from("irrelevant"), "multipart/form-data")),
      /boundary/i,
    );
  });

  test("throws when the Content-Type header is not multipart/form-data", async () => {
    await assert.rejects(
      () => parseMultipart(mockReq(Buffer.from("irrelevant"), "application/x-www-form-urlencoded")),
      /multipart\/form-data/i,
    );
  });
});

// ---------------------------------------------------------------------------
// Regression: a truncated upload could report success after dropping the
// incomplete receipt part. In this system a missing receipt is a refused
// reimbursement, so a short body must fail loudly instead.
// ---------------------------------------------------------------------------

const TRUNCATION_BOUNDARY = "----RaiseTruncationTest";

function crlf(text: string): Buffer {
  return Buffer.from(text.split("\n").join("\r\n"), "latin1");
}

test("a truncated body is rejected rather than silently losing the file", () => {
  const truncated = crlf(
    `--${TRUNCATION_BOUNDARY}\n` +
      `Content-Disposition: form-data; name="note"\n\n` +
      `hello\n` +
      `--${TRUNCATION_BOUNDARY}\n` +
      `Content-Disposition: form-data; name="file"; filename="receipt.png"\n` +
      `Content-Type: image/png\n\n` +
      `PNGDA`,
  );

  assert.throws(
    () => parseMultipartBody(truncated, TRUNCATION_BOUNDARY),
    /cut short|closing boundary/i,
    "a truncated upload must not be reported as a success",
  );
});

test("a complete body with the closing boundary still parses", () => {
  const png = Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]), Buffer.from("PNGDATA")]);
  const complete = buildBody(TRUNCATION_BOUNDARY, [field("note", "hello"), file("file", "receipt.png", "image/png", png)]);

  const result = parseMultipartBody(complete, TRUNCATION_BOUNDARY);
  assert.equal(result.fields["note"], "hello");
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0]?.filename, "receipt.png");
  assert.ok(result.files[0]?.bytes.subarray(0,8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a])));
});

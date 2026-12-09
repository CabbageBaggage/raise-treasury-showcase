import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { seedDatabaseIfMissing } from "../src/ops/bootstrap.ts";
import { assertBooksInitialised } from "../src/ops/readiness.ts";
import { openMemoryDb } from "../src/db/index.ts";
import { reconstructedSampleDb } from "./helpers/sample-books.ts";

test("a release seed initializes an empty volume once and never overwrites live books", () => {
  const root = mkdtempSync(join(tmpdir(), "raise-bootstrap-"));
  try {
    const seed = join(root, "seed.db");
    const target = join(root, "data", "treasury.db");
    writeFileSync(seed, "verified release candidate", "utf8");
    assert.equal(seedDatabaseIfMissing(target, seed), true);
    assert.equal(readFileSync(target, "utf8"), "verified release candidate");

    writeFileSync(target, "live volume data", "utf8");
    writeFileSync(seed, "newer image seed", "utf8");
    assert.equal(seedDatabaseIfMissing(target, seed), false);
    assert.equal(readFileSync(target, "utf8"), "live volume data");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("startup refuses an empty database with the readiness message, and accepts reconstructed books", () => {
  const empty = openMemoryDb();
  try {
    assert.throws(() => assertBooksInitialised(empty), /Initialised books: The mounted database is empty\..*node src\/cli\.ts reconstruct/s);
  } finally {
    empty.close();
  }
  const books = reconstructedSampleDb();
  try {
    assert.doesNotThrow(() => assertBooksInitialised(books));
  } finally {
    books.close();
  }
});

import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openMemoryDb } from "../src/db/index.ts";
import { backupBundle } from "../src/ops/snapshot.ts";

const created: string[] = [];

afterEach(() => {
  for (const path of created.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("backupBundle", () => {
  it("backs up both the database and receipt bytes", () => {
    const root = mkdtempSync(join(tmpdir(), "raise-backup-test-"));
    created.push(root);
    const receipts = join(root, "receipts");
    const out = join(root, "backups");
    mkdirSync(receipts);
    writeFileSync(join(receipts, "receipt.pdf"), Buffer.from([1, 2, 3, 4]));

    const result = backupBundle(openMemoryDb(), out, receipts, 30, "2026-08-11T12-00-00");
    assert.equal(existsSync(result.databasePath), true);
    assert.deepEqual(readFileSync(join(result.path, "receipts", "receipt.pdf")), Buffer.from([1, 2, 3, 4]));
    assert.equal(result.receiptsIncluded, true);
  });

  it("prunes only old Raise Treasury backup bundles", () => {
    const root = mkdtempSync(join(tmpdir(), "raise-backup-prune-"));
    created.push(root);
    const out = join(root, "backups");
    mkdirSync(out);
    mkdirSync(join(out, "unrelated-folder"));
    const db = openMemoryDb();
    backupBundle(db, out, join(root, "absent"), 1, "2026-08-10T12-00-00");
    const result = backupBundle(db, out, join(root, "absent"), 1, "2026-08-11T12-00-00");
    assert.deepEqual(result.pruned, ["raise-treasury-2026-08-10T12-00-00"]);
    assert.equal(existsSync(join(out, "unrelated-folder")), true);
  });
});

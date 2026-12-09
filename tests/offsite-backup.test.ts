import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import * as tar from "tar";
import { CURRENT_SCHEMA_VERSION, openDb } from "../src/db/index.ts";
import { decryptBackupFile, encryptBackupDirectory, inspectBackupBundle } from "../src/ops/offsite-backup.ts";
import { backupBundle } from "../src/ops/snapshot.ts";
import { writeReconstructedSampleDb } from "./helpers/sample-books.ts";

test("encrypted backup round-trips database and receipt bytes", async () => {
  const root = mkdtempSync(join(tmpdir(), "raise-offsite-backup-"));
  try {
    const source = join(root, "source");
    const restored = join(root, "restored");
    mkdirSync(join(source, "receipts"), { recursive: true });
    mkdirSync(restored);
    writeFileSync(join(source, "treasury.db"), Buffer.from([0, 1, 2, 3, 255]));
    writeFileSync(join(source, "receipts", "receipt"), "receipt bytes", "utf8");

    const key = Buffer.from("11".repeat(32), "hex");
    const encrypted = join(root, "backup.aes256gcm");
    const archive = join(root, "backup.tar.gz");
    await encryptBackupDirectory(source, encrypted, key);
    assert.notDeepEqual(readFileSync(encrypted).subarray(0, 5), readFileSync(join(source, "treasury.db")));

    decryptBackupFile(encrypted, archive, key);
    await tar.x({ cwd: restored, file: archive });
    assert.deepEqual(readFileSync(join(restored, "treasury.db")), Buffer.from([0, 1, 2, 3, 255]));
    assert.equal(readFileSync(join(restored, "receipts", "receipt"), "utf8"), "receipt bytes");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a wrong recovery key is rejected by the GCM authentication tag", async () => {
  const root = mkdtempSync(join(tmpdir(), "raise-offsite-backup-wrong-key-"));
  try {
    const source = join(root, "source");
    mkdirSync(source);
    writeFileSync(join(source, "treasury.db"), "data", "utf8");
    const encrypted = join(root, "backup.aes256gcm");
    await encryptBackupDirectory(source, encrypted, Buffer.from("22".repeat(32), "hex"));
    assert.throws(
      () => decryptBackupFile(encrypted, join(root, "out.tar.gz"), Buffer.from("33".repeat(32), "hex")),
      /authenticate|Unsupported state/i,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a restored bundle is proved usable, and a damaged one is not", async () => {
  const root = mkdtempSync(join(tmpdir(), "raise-restore-test-"));
  try {
    // A real, fully reconstructed ledger (the synthetic sample books), so the
    // "Ledger ties to bank" check has genuine bank rows to tie to.
    const livePath = join(root, "treasury.db");
    writeReconstructedSampleDb(livePath);
    const receiptDir = join(root, "receipts");
    mkdirSync(join(receiptDir, "2026"), { recursive: true });
    writeFileSync(join(receiptDir, "2026", "one.jpg"), "first", "utf8");
    writeFileSync(join(receiptDir, "2026", "two.pdf"), "second", "utf8");

    const db = openDb(livePath);
    const bundle = backupBundle(db, join(root, "bundles"), receiptDir);
    db.close();

    // Go through the real off-volume path rather than inspecting the bundle
    // directory directly, so encryption and extraction are covered too.
    const key = Buffer.from("44".repeat(32), "hex");
    const encrypted = join(root, "bundle.aes256gcm");
    const archive = join(root, "bundle.tar.gz");
    const restored = join(root, "restored");
    mkdirSync(restored);
    await encryptBackupDirectory(bundle.path, encrypted, key);
    decryptBackupFile(encrypted, archive, key);
    await tar.x({ cwd: restored, file: archive });

    const good = inspectBackupBundle(restored);
    assert.equal(good.passed, true, good.checks.filter((check) => !check.passed).map((check) => check.detail).join("; "));
    assert.equal(good.schemaVersion, CURRENT_SCHEMA_VERSION);
    assert.equal(good.quickCheck, "ok");
    assert.equal(good.foreignKeyFailures, 0);
    assert.equal(good.receiptFiles, 2);
    assert.equal(good.checks.length, 5);

    // A restore test that cannot fail proves nothing, so damage the restored
    // copy the way a silent corruption would and confirm it is caught.
    const damaged = new DatabaseSync(join(restored, "treasury.db"));
    damaged.exec("UPDATE ledger_entries SET amount_pence = amount_pence + 100 WHERE id = (SELECT MIN(id) FROM ledger_entries)");
    damaged.close();

    const bad = inspectBackupBundle(restored);
    assert.equal(bad.passed, false);
    assert.equal(bad.checks.find((check) => check.name === "Ledger ties to bank")?.passed, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a backup one migration behind warns but still counts as restorable", async () => {
  const root = mkdtempSync(join(tmpdir(), "raise-restore-schema-"));
  try {
    const livePath = join(root, "treasury.db");
    writeReconstructedSampleDb(livePath);
    const db = openDb(livePath);
    const bundle = backupBundle(db, join(root, "bundles"), join(root, "no-receipts"));
    db.close();

    // Wind the restored copy back a migration, which is exactly what an
    // off-volume backup taken before a release looks like.
    const older = new DatabaseSync(join(bundle.path, "treasury.db"));
    older.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION - 1}`);
    older.close();

    const behind = inspectBackupBundle(bundle.path);
    assert.equal(behind.schemaState, "older");
    assert.equal(behind.passed, true, "an older schema migrates forward on restore; it is not a broken backup");
    assert.match(behind.warnings.join(" "), /predates a migration/);
    // The absent receipt directory is the other thing worth being told about.
    assert.equal(behind.receiptFiles, 0);
    assert.match(behind.warnings.join(" "), /No receipt files/);

    // A schema from the future is different in kind: this build cannot open it.
    const newer = new DatabaseSync(join(bundle.path, "treasury.db"));
    newer.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION + 1}`);
    newer.close();

    const ahead = inspectBackupBundle(bundle.path);
    assert.equal(ahead.schemaState, "newer");
    assert.equal(ahead.passed, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

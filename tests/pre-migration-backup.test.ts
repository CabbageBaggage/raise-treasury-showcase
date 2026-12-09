import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, test } from "node:test";
import { CURRENT_SCHEMA_VERSION, openDb } from "../src/db/index.ts";
import { backupBeforeMigration } from "../src/ops/pre-migration-backup.ts";

const directories: string[] = [];
function tempDir(): string {
  const path = mkdtempSync(join(tmpdir(), "raise-treasury-migration-test-"));
  directories.push(path);
  return path;
}
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe("migration release guards", () => {
  test("refuses a database newer than the application before running any migration", () => {
    const path = join(tempDir(), "future.db");
    const database = new DatabaseSync(path);
    database.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION + 1}`);
    database.close();
    assert.throws(() => openDb(path), /newer than this application supports/);
  });

  test("copies, quick-checks and hashes an older closed database before migration", () => {
    const path = join(tempDir(), "treasury.db");
    const database = new DatabaseSync(path);
    database.exec("CREATE TABLE evidence (id INTEGER PRIMARY KEY, note TEXT NOT NULL); INSERT INTO evidence(note) VALUES ('kept'); PRAGMA user_version = 10;");
    database.close();

    const backup = backupBeforeMigration(path);
    assert.ok(backup);
    assert.equal(existsSync(backup), true);
    assert.equal(existsSync(`${backup}.sha256`), true);
    assert.match(readFileSync(`${backup}.sha256`, "utf8"), /^[0-9a-f]{64}  pre-migration-schema-10-/);
    const restored = new DatabaseSync(backup, { readOnly: true });
    assert.equal((restored.prepare("PRAGMA quick_check").get() as { quick_check: string }).quick_check, "ok");
    assert.equal((restored.prepare("SELECT note FROM evidence").get() as { note: string }).note, "kept");
    restored.close();
  });

  test("does not create redundant backups at the current schema", () => {
    const path = join(tempDir(), "current.db");
    const database = new DatabaseSync(path);
    database.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION}`);
    database.close();
    assert.equal(backupBeforeMigration(path), undefined);
  });
});

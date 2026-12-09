import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "../db/index.ts";

/**
 * Nightly snapshots.
 *
 * `VACUUM INTO` is used rather than copying the file, because the database
 * runs in WAL mode: copying treasury.db alone can capture a torn state with
 * committed transactions still sitting in the -wal file. VACUUM INTO writes a
 * consistent, self-contained database with no separate journal.
 *
 * Point `outDir` at a folder that the Google Drive client syncs and the
 * off-site backup happens by itself, with no API credentials to expire and no
 * dependency on anyone's account remaining active.
 */

export type SnapshotResult = {
  readonly path: string;
  readonly bytes: number;
  readonly pruned: readonly string[];
};

export type BackupResult = {
  readonly path: string;
  readonly databasePath: string;
  readonly receiptsIncluded: boolean;
  readonly pruned: readonly string[];
};

export function snapshot(db: Db, outDir: string, keep = 30, stamp = timestamp()): SnapshotResult {
  mkdirSync(outDir, { recursive: true });

  const path = join(outDir, `treasury-${stamp}.db`);
  // The path is interpolated into SQL because VACUUM INTO takes no parameter;
  // single quotes are doubled so a quote in the path cannot break out.
  db.exec(`VACUUM INTO '${path.replaceAll("'", "''")}'`);

  return { path, bytes: statSync(path).size, pruned: pruneOldSnapshots(outDir, keep) };
}

/** Keep the most recent `keep` snapshots; delete the rest. */
export function pruneOldSnapshots(outDir: string, keep: number): string[] {
  const snapshots = readdirSync(outDir)
    .filter((name) => /^treasury-.*\.db$/.test(name))
    .sort()
    .reverse();

  const doomed = snapshots.slice(keep);
  for (const name of doomed) unlinkSync(join(outDir, name));
  return doomed;
}

/**
 * A restorable backup contains both durable stores: a consistent SQLite copy
 * and the uploaded receipt files referenced by it. The destination should be
 * off-host or synchronised off-host; a second copy on the same volume is not
 * disaster recovery.
 */
export function backupBundle(
  db: Db,
  outDir: string,
  receiptDir: string,
  keep = 30,
  stamp = timestamp(),
): BackupResult {
  mkdirSync(outDir, { recursive: true });
  const path = join(outDir, `raise-treasury-${stamp}`);
  mkdirSync(path);
  const databasePath = join(path, "treasury.db");
  db.exec(`VACUUM INTO '${databasePath.replaceAll("'", "''")}'`);

  const receiptsIncluded = existsSync(receiptDir);
  if (receiptsIncluded) cpSync(receiptDir, join(path, "receipts"), { recursive: true });

  const bundles = readdirSync(outDir)
    .filter((name) => /^raise-treasury-\d{4}-\d{2}-\d{2}T/.test(name))
    .sort()
    .reverse();
  const pruned = bundles.slice(keep);
  for (const name of pruned) rmSync(join(outDir, name), { recursive: true });
  return { path, databasePath, receiptsIncluded, pruned };
}

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
}

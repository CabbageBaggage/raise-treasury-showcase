import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CURRENT_SCHEMA_VERSION } from "../db/index.ts";

/** Copy and independently open the closed SQLite file before any migration. */
export function backupBeforeMigration(databasePath: string): string | undefined {
  if (!existsSync(databasePath)) return undefined;
  const source = new DatabaseSync(databasePath, { readOnly: true });
  const version = (source.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  source.close();
  if (version >= CURRENT_SCHEMA_VERSION) return undefined;

  const backupDir = join(dirname(databasePath), "backups");
  mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replaceAll(/[:.]/g, "-");
  const destination = join(backupDir, `pre-migration-schema-${version}-${stamp}.db`);
  copyFileSync(databasePath, destination);
  const restored = new DatabaseSync(destination, { readOnly: true });
  const quick = (restored.prepare("PRAGMA quick_check").get() as { quick_check?: string }).quick_check;
  restored.close();
  if (quick !== "ok") throw new Error(`Pre-migration backup ${basename(destination)} failed SQLite quick_check.`);
  const digest = createHash("sha256").update(readFileSync(destination)).digest("hex");
  writeFileSync(`${destination}.sha256`, `${digest}  ${basename(destination)}\n`, { mode: 0o600 });
  return destination;
}

import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Seed a brand-new persistent volume exactly once from a database file baked
 * into the deployment image, if one is present. Existing volume data always
 * wins. This repository ships no seed file, so on a clean build this is a
 * no-op; a deployment that supplies one should treat that image as private.
 */
export function seedDatabaseIfMissing(targetPath: string, seedPath = "/app/seed/treasury.db"): boolean {
  if (existsSync(targetPath) || !existsSync(seedPath)) return false;
  mkdirSync(dirname(targetPath), { recursive: true });
  copyFileSync(seedPath, targetPath);
  return true;
}

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  appendFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { DatabaseSync } from "node:sqlite";
import type { Readable } from "node:stream";
import * as tar from "tar";
import { CURRENT_SCHEMA_VERSION, type Db } from "../db/index.ts";
import { runIntegrityChecks, type IntegrityCheck } from "../domain/balances.ts";
import { getPenceSetting } from "../domain/settings.ts";
import { backupBundle } from "./snapshot.ts";

const MAGIC = Buffer.from("RAISEBK1", "ascii");
const IV_BYTES = 12;
const TAG_BYTES = 16;
const OFFSITE_PREFIX = "encrypted-backups/";

type BucketConfig = {
  readonly endpoint: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly bucket: string;
  readonly region: string;
};

export type OffsiteBackupResult = {
  readonly objectKey: string;
  readonly encryptedBytes: number;
  readonly localBundlePath: string;
  readonly prunedObjects: readonly string[];
};

export type RemoteBackup = {
  readonly objectKey: string;
  readonly bytes: number;
  readonly lastModified: string | undefined;
};

export type BackupBundleInspection = {
  readonly databasePath: string;
  readonly schemaVersion: number;
  /** Whether the stored schema is behind, level with or ahead of this build. */
  readonly schemaState: "older" | "current" | "newer";
  readonly quickCheck: string;
  readonly foreignKeyFailures: number;
  readonly receiptFiles: number;
  readonly checks: readonly IntegrityCheck[];
  /** Things worth saying out loud which do not make the backup unusable. */
  readonly warnings: readonly string[];
  readonly passed: boolean;
};

export type RestoreTestResult = BackupBundleInspection & {
  readonly objectKey: string;
  readonly encryptedBytes: number;
  readonly lastModified: string | undefined;
  /** Hours since the bundle was uploaded, when the store reports a date. */
  readonly ageHours: number | undefined;
  /** True when the newest bundle is older than the allowed age. */
  readonly stale: boolean;
};

/**
 * How old the newest backup may be before the test fails rather than warns.
 * Backups run nightly, so this allows one missed night before complaining. A
 * backup that restores perfectly is still a bad backup if it is a fortnight old,
 * and nothing else in the system would notice that the scheduler had stopped.
 */
export const MAX_BACKUP_AGE_HOURS = 48;

function requiredEnv(name: string): string {
  const value = (process.env[name] ?? "").trim();
  if (value === "") throw new Error(`${name} is not configured.`);
  return value;
}

function bucketConfig(): BucketConfig {
  return {
    endpoint: requiredEnv("AWS_ENDPOINT_URL"),
    accessKeyId: requiredEnv("AWS_ACCESS_KEY_ID"),
    secretAccessKey: requiredEnv("AWS_SECRET_ACCESS_KEY"),
    bucket: requiredEnv("AWS_S3_BUCKET_NAME"),
    region: requiredEnv("AWS_DEFAULT_REGION"),
  };
}

function backupKey(): Buffer {
  const encoded = requiredEnv("RAISE_BACKUP_KEY");
  if (!/^[0-9a-fA-F]{64}$/.test(encoded)) {
    throw new Error("RAISE_BACKUP_KEY must be exactly 64 hexadecimal characters.");
  }
  return Buffer.from(encoded, "hex");
}

function s3(config: BucketConfig): S3Client {
  return new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    forcePathStyle: true,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
  });
}

/**
 * Archive a complete local backup and encrypt it using AES-256-GCM.
 *
 * File format: `RAISEBK1` magic, 12-byte IV, ciphertext, 16-byte auth tag.
 * GCM means a wrong recovery key or one changed byte makes restoration fail
 * rather than producing subtly corrupted accounts.
 */
export async function encryptBackupDirectory(directory: string, encryptedPath: string, key = backupKey()): Promise<void> {
  const archivePath = `${encryptedPath}.tar.gz`;
  await pipeline(tar.c({ cwd: directory, gzip: true, portable: true }, ["."]), createWriteStream(archivePath));

  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const out = createWriteStream(encryptedPath);
  out.write(Buffer.concat([MAGIC, iv]));
  await pipeline(createReadStream(archivePath), cipher, out);
  appendFileSync(encryptedPath, cipher.getAuthTag());
  rmSync(archivePath, { force: true });
}

/** Test/restore helper: authenticate and decrypt an encrypted backup to tar.gz. */
export function decryptBackupFile(encryptedPath: string, archivePath: string, key = backupKey()): void {
  const payload = readFileSync(encryptedPath);
  if (payload.length <= MAGIC.length + IV_BYTES + TAG_BYTES || !payload.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error("Not a Raise Treasury encrypted backup.");
  }
  const ivStart = MAGIC.length;
  const ciphertextStart = ivStart + IV_BYTES;
  const tagStart = payload.length - TAG_BYTES;
  const decipher = createDecipheriv("aes-256-gcm", key, payload.subarray(ivStart, ciphertextStart));
  decipher.setAuthTag(payload.subarray(tagStart));
  writeFileSync(archivePath, Buffer.concat([decipher.update(payload.subarray(ciphertextStart, tagStart)), decipher.final()]));
}

async function pruneRemote(client: S3Client, config: BucketConfig, keep: number): Promise<string[]> {
  const listed = await client.send(new ListObjectsV2Command({ Bucket: config.bucket, Prefix: OFFSITE_PREFIX }));
  const objects = (listed.Contents ?? [])
    .flatMap((item) => (item.Key === undefined ? [] : [{ key: item.Key, at: item.LastModified?.getTime() ?? 0 }]))
    .sort((left, right) => right.at - left.at || right.key.localeCompare(left.key));
  const doomed = objects.slice(keep).map((item) => item.key);
  if (doomed.length > 0) {
    await client.send(
      new DeleteObjectsCommand({
        Bucket: config.bucket,
        Delete: { Objects: doomed.map((Key) => ({ Key })), Quiet: true },
      }),
    );
  }
  return doomed;
}

/** Create, encrypt, upload and retain a complete database+receipt backup. */
export async function uploadEncryptedBackup(
  db: Db,
  options: {
    readonly workDir: string;
    readonly receiptDir: string;
    readonly localKeep?: number;
    readonly remoteKeep?: number;
  },
): Promise<OffsiteBackupResult> {
  const config = bucketConfig();
  mkdirSync(options.workDir, { recursive: true });
  const bundle = backupBundle(db, options.workDir, options.receiptDir, options.localKeep ?? 7);
  const encryptedPath = `${bundle.path}.tar.gz.aes256gcm`;
  await encryptBackupDirectory(bundle.path, encryptedPath);

  const objectKey = `${OFFSITE_PREFIX}${basename(encryptedPath)}`;
  const client = s3(config);
  try {
    const size = statSync(encryptedPath).size;
    await client.send(
      new PutObjectCommand({
        Bucket: config.bucket,
        Key: objectKey,
        Body: createReadStream(encryptedPath),
        ContentLength: size,
        ContentType: "application/octet-stream",
        Metadata: { format: "RAISEBK1", cipher: "AES-256-GCM" },
      }),
    );
    const prunedObjects = await pruneRemote(client, config, options.remoteKeep ?? 30);
    return { objectKey, encryptedBytes: size, localBundlePath: bundle.path, prunedObjects };
  } finally {
    client.destroy();
    rmSync(encryptedPath, { force: true });
  }
}

// --------------------------------------------------------------- restore test

/**
 * A backup nobody has restored is a hope, not a safety net, and this system's
 * whole escape hatch rests on one. Nothing read the encrypted bundles back
 * until now: the scheduler uploaded them and that was the end of it.
 *
 * These three functions close that loop. They only ever read: the bundle is
 * fetched to a working directory, opened read-only and thrown away. Nothing
 * touches the live volume, the live database or the bucket's contents, so a
 * restore test is safe to run against production at any time.
 */

/** Count every file under a directory, following none of it into the database. */
function countFiles(directory: string): number {
  if (!existsSync(directory)) return 0;
  let total = 0;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    total += entry.isDirectory() ? countFiles(join(directory, entry.name)) : 1;
  }
  return total;
}

/**
 * Open a restored bundle and decide whether it is a usable set of books.
 *
 * Read-only is not a nicety here. `openDb` applies pending migrations, so
 * opening a restored copy the ordinary way would silently rewrite the very
 * artefact under test and report on something other than what was stored.
 */
export function inspectBackupBundle(bundleDir: string): BackupBundleInspection {
  const databasePath = join(bundleDir, "treasury.db");
  if (!existsSync(databasePath)) {
    throw new Error(`Restored bundle has no treasury.db at ${databasePath}.`);
  }

  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const quickCheckRow = db.prepare("PRAGMA quick_check").get() as Record<string, unknown> | undefined;
    const quickCheck = String(Object.values(quickCheckRow ?? {})[0] ?? "no result");
    const schemaVersion = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    const foreignKeyFailures = (db.prepare("PRAGMA foreign_key_check").all() as unknown[]).length;
    const checks = runIntegrityChecks(db, getPenceSetting(db, "opening.balance_pence"));

    // An older schema is not a broken backup: restoring it migrates forward the
    // same way the live volume did. Failing on it cries wolf every time a
    // migration lands ahead of the next backup, which is exactly when the real
    // message should be "take a fresh one", not "do not rely on this".
    // A NEWER schema is fatal, because this build cannot open it at all.
    const schemaState =
      schemaVersion === CURRENT_SCHEMA_VERSION ? "current" : schemaVersion < CURRENT_SCHEMA_VERSION ? "older" : "newer";
    const receiptFiles = countFiles(join(bundleDir, "receipts"));

    const warnings: string[] = [];
    if (schemaState === "older") {
      warnings.push(
        `Schema ${schemaVersion} is behind this build's ${CURRENT_SCHEMA_VERSION}, so this backup predates a ` +
          "migration. It would restore and migrate forward, but anything that migration recorded is not in it.",
      );
    }
    if (receiptFiles === 0) {
      warnings.push(
        "No receipt files are in this bundle. That is correct only if no receipt has ever been uploaded; " +
          "otherwise the receipt directory was missing when the backup ran and evidence is not being backed up.",
      );
    }

    return {
      databasePath,
      schemaVersion,
      schemaState,
      quickCheck,
      foreignKeyFailures,
      receiptFiles,
      checks,
      warnings,
      passed:
        quickCheck === "ok" &&
        foreignKeyFailures === 0 &&
        schemaState !== "newer" &&
        checks.every((check) => check.passed),
    };
  } finally {
    db.close();
  }
}

/** Every encrypted bundle currently in the bucket, newest first. */
export async function listEncryptedBackups(): Promise<readonly RemoteBackup[]> {
  const config = bucketConfig();
  const client = s3(config);
  try {
    const listed = await client.send(new ListObjectsV2Command({ Bucket: config.bucket, Prefix: OFFSITE_PREFIX }));
    return (listed.Contents ?? [])
      .flatMap((item) =>
        item.Key === undefined
          ? []
          : [{ objectKey: item.Key, bytes: item.Size ?? 0, lastModified: item.LastModified?.toISOString() }],
      )
      .sort((left, right) => right.objectKey.localeCompare(left.objectKey));
  } finally {
    client.destroy();
  }
}

/**
 * Fetch one encrypted bundle, decrypt it, restore it into `workDir` and prove
 * the books inside it are intact. Defaults to the most recent bundle, which is
 * the one a real recovery would reach for.
 */
export async function restoreTestBackup(options: {
  readonly workDir: string;
  readonly objectKey?: string;
}): Promise<RestoreTestResult> {
  const config = bucketConfig();
  const client = s3(config);
  try {
    let objectKey = options.objectKey;
    let lastModified: string | undefined;
    if (objectKey === undefined) {
      const listed = await client.send(new ListObjectsV2Command({ Bucket: config.bucket, Prefix: OFFSITE_PREFIX }));
      const newest = (listed.Contents ?? [])
        .flatMap((item) => (item.Key === undefined ? [] : [item]))
        .sort((left, right) => (right.Key ?? "").localeCompare(left.Key ?? ""))[0];
      if (newest?.Key === undefined) {
        throw new Error(`No encrypted backup found under ${OFFSITE_PREFIX} in ${config.bucket}.`);
      }
      objectKey = newest.Key;
      lastModified = newest.LastModified?.toISOString();
    }

    rmSync(options.workDir, { recursive: true, force: true });
    mkdirSync(options.workDir, { recursive: true });
    const encryptedPath = join(options.workDir, basename(objectKey));
    const archivePath = join(options.workDir, "restored.tar.gz");
    const bundleDir = join(options.workDir, "bundle");

    const object = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: objectKey }));
    if (object.Body === undefined) throw new Error(`${objectKey} returned no body.`);
    await pipeline(object.Body as Readable, createWriteStream(encryptedPath));

    // Authenticated decryption: a bundle altered in the bucket fails here
    // rather than producing a plausible-looking database.
    decryptBackupFile(encryptedPath, archivePath);
    mkdirSync(bundleDir, { recursive: true });
    await tar.x({ file: archivePath, cwd: bundleDir });

    const inspection = inspectBackupBundle(bundleDir);
    const uploadedAt = lastModified ?? object.LastModified?.toISOString();
    const ageHours =
      uploadedAt === undefined ? undefined : (Date.now() - Date.parse(uploadedAt)) / 3_600_000;
    const stale = ageHours !== undefined && ageHours > MAX_BACKUP_AGE_HOURS;

    return {
      ...inspection,
      warnings: stale
        ? [
            ...inspection.warnings,
            `The newest backup is ${ageHours === undefined ? "of unknown age" : `${Math.round(ageHours)} hours old`}, ` +
              `beyond the ${MAX_BACKUP_AGE_HOURS}-hour limit. Everything since is unprotected; check the scheduler.`,
          ]
        : inspection.warnings,
      passed: inspection.passed && !stale,
      objectKey,
      encryptedBytes: statSync(encryptedPath).size,
      lastModified: uploadedAt,
      ageHours,
      stale,
    };
  } finally {
    client.destroy();
  }
}

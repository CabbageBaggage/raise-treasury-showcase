import type { Db } from "../db/index.ts";
import { runIntegrityChecks } from "../domain/balances.ts";
import { getPenceSetting } from "../domain/settings.ts";
import { CURRENT_SCHEMA_VERSION } from "../db/index.ts";

export type ReadinessItem = {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
  readonly required: boolean;
};

function env(name: string): string {
  return (process.env[name] ?? "").trim();
}

function configured(name: string, minimumLength = 1): boolean {
  return env(name).length >= minimumLength;
}

function validPublicOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.username === "" &&
      url.password === "" &&
      url.pathname === "/" &&
      url.search === "" &&
      url.hash === ""
    );
  } catch {
    return false;
  }
}

export function databaseReadiness(db: Db): ReadinessItem[] {
  const quick = db.prepare("PRAGMA quick_check").get() as { quick_check?: string } | undefined;
  const chapterCount = (db.prepare("SELECT COUNT(*) AS count FROM chapters").get() as { count: number }).count;
  const opening = db.prepare("SELECT value FROM settings WHERE key = 'opening.balance_pence'").get() as
    | { value: string }
    | undefined;
  const schemaVersion = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;

  const items: ReadinessItem[] = [
    {
      name: "Schema version",
      passed: schemaVersion === CURRENT_SCHEMA_VERSION,
      detail: `Schema ${schemaVersion}; release expects exactly ${CURRENT_SCHEMA_VERSION}.`,
      required: true,
    },
    {
      name: "SQLite database",
      passed: quick?.quick_check === "ok",
      detail: quick?.quick_check === "ok" ? "PRAGMA quick_check passed." : `SQLite reported ${quick?.quick_check ?? "no result"}.`,
      required: true,
    },
    {
      name: "Initialised books",
      passed: chapterCount > 0 && opening !== undefined,
      detail:
        chapterCount > 0 && opening !== undefined
          ? `${chapterCount} chapters and the opening balance are present.`
          : "The mounted database is empty. Restore treasury.db from a backup, or build the sample books outside the container with `node src/cli.ts reconstruct --db treasury.db` and copy that file to the volume (as CI does), before starting the service.",
      required: true,
    },
  ];

  if (chapterCount > 0 && opening !== undefined) {
    for (const check of runIntegrityChecks(db, getPenceSetting(db, "opening.balance_pence"))) {
      items.push({ name: check.name, passed: check.passed, detail: check.detail, required: true });
    }
  }
  return items;
}

export function configurationReadiness(): ReadinessItem[] {
  const publicUrl = env("RAISE_PUBLIC_URL");
  const googlePair = configured("GOOGLE_CLIENT_ID") && configured("GOOGLE_CLIENT_SECRET");
  const resendPrepared = configured("RAISE_RESEND_API_KEY") && configured("RAISE_RESEND_WEBHOOK_SECRET");
  const backupBucket = [
    "AWS_ENDPOINT_URL",
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_S3_BUCKET_NAME",
    "AWS_DEFAULT_REGION",
  ].every((name) => configured(name));
  return [
    {
      name: "Session secret",
      passed: configured("RAISE_SECRET", 32),
      detail: "RAISE_SECRET must be a stable random value of at least 32 characters.",
      required: true,
    },
    {
      name: "Payee encryption key",
      passed: /^[0-9a-fA-F]{64}$/.test(env("RAISE_PAYEE_KEY")),
      detail: "RAISE_PAYEE_KEY must be exactly 64 hexadecimal characters and retained for restores.",
      required: true,
    },
    {
      name: "Canonical public URL",
      passed: validPublicOrigin(publicUrl),
      detail: "RAISE_PUBLIC_URL must be the production HTTPS origin, with no path.",
      required: true,
    },
    {
      name: "Treasurer recovery password",
      passed: configured("RAISE_TREASURER_PASSWORD", 16),
      detail: "Set a unique RAISE_TREASURER_PASSWORD of at least 16 characters.",
      required: true,
    },
    {
      name: "Legacy Director recovery password",
      passed:
        configured("RAISE_DIRECTOR_PASSWORD", 16) &&
        env("RAISE_DIRECTOR_PASSWORD") !== env("RAISE_TREASURER_PASSWORD"),
      detail: "Optional compatibility recovery for an existing Director incident path; it cannot approve or reveal bank details.",
      required: false,
    },
    {
      name: "Google sign-in",
      passed: googlePair && configured("GOOGLE_BOOTSTRAP_EMAIL"),
      detail: "Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_BOOTSTRAP_EMAIL; register /auth/google/callback.",
      required: true,
    },
    {
      name: "Notification delivery",
      passed: resendPrepared,
      detail: "Place the narrow Resend API key and signed-webhook secret directly in Railway. Delivery remains controlled separately by RAISE_EMAIL_DELIVERY_ENABLED.",
      required: true,
    },
    {
      name: "Trusted proxy address",
      passed: env("RAISE_TRUST_PROXY") === "true",
      detail: "Set RAISE_TRUST_PROXY=true only when the host overwrites X-Forwarded-For with the real client IP; otherwise password throttling uses the direct peer.",
      required: false,
    },
    {
      name: "Receipt extraction",
      passed: configured("OPENAI_API_KEY"),
      detail: "OPENAI_API_KEY is required at launch; extraction remains fail-closed if the API is temporarily unavailable.",
      required: true,
    },
    {
      name: "Encrypted off-volume backups",
      passed: /^[0-9a-fA-F]{64}$/.test(env("RAISE_BACKUP_KEY")) && backupBucket,
      detail:
        "Set the 64-hex RAISE_BACKUP_KEY and Railway bucket AWS_* variables so complete encrypted backups leave the SQLite volume.",
      required: true,
    },
  ];
}

/**
 * Refuse to go further on a database with no books in it. Startup calls this
 * before the budget bootstrap, which needs the chapters to exist, so an empty
 * volume fails with the readiness message rather than a foreign-key error.
 */
export function assertBooksInitialised(db: Db): void {
  const item = databaseReadiness(db).find((check) => check.name === "Initialised books");
  if (item !== undefined && !item.passed) {
    throw new Error(`Raise Treasury is not ready to start:\n- ${item.name}: ${item.detail}`);
  }
}

export function assertRuntimeReady(db: Db): void {
  const databaseFailures = databaseReadiness(db).filter((item) => item.required && !item.passed);
  const configFailures =
    process.env["NODE_ENV"] === "production"
      ? configurationReadiness().filter((item) => item.required && !item.passed)
      : [];
  const failures = [...databaseFailures, ...configFailures];
  if (failures.length > 0) {
    throw new Error(`Raise Treasury is not ready to start:\n${failures.map((item) => `- ${item.name}: ${item.detail}`).join("\n")}`);
  }
}

export function isHealthy(db: Db): boolean {
  return databaseReadiness(db).every((item) => !item.required || item.passed);
}

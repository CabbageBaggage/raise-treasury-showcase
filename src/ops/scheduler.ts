import type { Db } from "../db/index.ts";
import { nowIso } from "../db/index.ts";
import { dispatchPending, queueNotification } from "../domain/notifications.ts";
import { queueSlaDigest } from "../domain/request-notifications.ts";
import { requestsBreachingSla } from "../domain/requests.ts";
import { uploadEncryptedBackup } from "./offsite-backup.ts";
import { queueChapterAccessReminders, revokeExpiredChapterMemberships } from "../domain/chapter-memberships.ts";
import { closeEndedBudgets } from "../domain/budget.ts";

export type OperationName = "mail" | "sla" | "backup";

export type OperationState = {
  readonly operation: OperationName;
  readonly lastStartedAt: string | undefined;
  readonly lastSucceededAt: string | undefined;
  readonly lastErrorAt: string | undefined;
  readonly lastError: string;
};

type RawState = {
  operation: string;
  lastStartedAt: string | null;
  lastSucceededAt: string | null;
  lastErrorAt: string | null;
  lastError: string;
};

export function operationState(db: Db, operation: OperationName): OperationState | undefined {
  const row = db
    .prepare(
      `SELECT operation, last_started_at AS lastStartedAt, last_succeeded_at AS lastSucceededAt,
              last_error_at AS lastErrorAt, last_error AS lastError
         FROM operations_state WHERE operation = ?`,
    )
    .get(operation) as unknown as RawState | undefined;
  if (row === undefined) return undefined;
  return {
    operation: row.operation as OperationName,
    lastStartedAt: row.lastStartedAt ?? undefined,
    lastSucceededAt: row.lastSucceededAt ?? undefined,
    lastErrorAt: row.lastErrorAt ?? undefined,
    lastError: row.lastError,
  };
}

function markStarted(db: Db, operation: OperationName, at: string): void {
  db.prepare(
    `INSERT INTO operations_state (operation, last_started_at, last_error)
     VALUES (?, ?, '')
     ON CONFLICT(operation) DO UPDATE SET last_started_at = excluded.last_started_at`,
  ).run(operation, at);
}

function markSucceeded(db: Db, operation: OperationName, at: string): void {
  db.prepare(
    `INSERT INTO operations_state (operation, last_started_at, last_succeeded_at, last_error)
     VALUES (?, ?, ?, '')
     ON CONFLICT(operation) DO UPDATE SET last_succeeded_at = excluded.last_succeeded_at, last_error = ''`,
  ).run(operation, at, at);
}

function markFailed(db: Db, operation: OperationName, at: string, error: string): void {
  db.prepare(
    `INSERT INTO operations_state (operation, last_started_at, last_error_at, last_error)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(operation) DO UPDATE SET last_error_at = excluded.last_error_at, last_error = excluded.last_error`,
  ).run(operation, at, at, error.slice(0, 4_000));
}

export function intervalDue(lastSucceededAt: string | undefined, intervalMs: number, now = Date.now()): boolean {
  if (lastSucceededAt === undefined) return true;
  const previous = Date.parse(lastSucceededAt);
  return !Number.isFinite(previous) || now - previous >= intervalMs;
}

export function backupDue(state: OperationState | undefined, intervalMs: number, now = Date.now()): boolean {
  const retryDelayMs = 60 * 60 * 1_000;
  const lastAttemptAt = state?.lastStartedAt;
  const lastSuccessAt = state?.lastSucceededAt;
  const unsuccessfulAttempt = lastAttemptAt !== undefined && lastAttemptAt !== lastSuccessAt;
  return intervalDue(lastSuccessAt, intervalMs, now) &&
    (!unsuccessfulAttempt || intervalDue(lastAttemptAt, retryDelayMs, now));
}

export function calendarDayDue(lastSucceededAt: string | undefined, today = nowIso().slice(0, 10)): boolean {
  return lastSucceededAt === undefined || lastSucceededAt.slice(0, 10) !== today;
}

function queueFailureAlert(db: Db, operation: OperationName, error: string, at: string): void {
  const subject = `Raise Treasury ${operation} automation failed`;
  const recipients = db
    .prepare(`SELECT DISTINCT email FROM users WHERE active = 1 AND role IN ('treasurer', 'president') ORDER BY email`)
    .all() as unknown as { email: string }[];
  for (const { email } of recipients) {
    const alreadyQueued = db
      .prepare(
        `SELECT 1 FROM notifications
          WHERE kind = 'operations_failure' AND to_email = ? AND subject = ? AND substr(created_at, 1, 10) = ?
          LIMIT 1`,
      )
      .get(email, subject, at.slice(0, 10));
    if (alreadyQueued !== undefined) continue;
    queueNotification(db, {
      kind: "operations_failure",
      toEmail: email,
      subject,
      body: `${operation} failed at ${at}.\n\n${error}\n\nThe app remains fail-closed; inspect Railway logs and the Operations health state.`,
    });
  }
}

async function runOperation(db: Db, operation: OperationName, work: () => Promise<void>, alert = true): Promise<void> {
  const startedAt = nowIso();
  markStarted(db, operation, startedAt);
  try {
    await work();
    markSucceeded(db, operation, nowIso());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    markFailed(db, operation, nowIso(), message);
    if (alert) queueFailureAlert(db, operation, message, nowIso());
    console.error(`[operations] ${operation} failed: ${message}`);
  }
}

export async function runOperationsTick(db: Db): Promise<void> {
  revokeExpiredChapterMemberships(db);
  queueChapterAccessReminders(db);
  closeEndedBudgets(db);
  await runOperation(
    db,
    "mail",
    async () => {
      const result = await dispatchPending(db);
      if (result.failed > 0) throw new Error(`${result.failed} notification(s) failed to send.`);
    },
    false,
  );

  const slaState = operationState(db, "sla");
  if (calendarDayDue(slaState?.lastSucceededAt)) {
    await runOperation(db, "sla", async () => {
      queueSlaDigest(db, requestsBreachingSla(db));
    });
  }

  const backupEveryMs = Number.parseInt(process.env["RAISE_BACKUP_INTERVAL_MS"] ?? "86400000", 10);
  const backupState = operationState(db, "backup");
  if (backupDue(backupState, backupEveryMs)) {
    await runOperation(db, "backup", async () => {
      await uploadEncryptedBackup(db, {
        workDir: process.env["RAISE_BACKUP_DIR"] ?? "/data/backups",
        receiptDir: process.env["RAISE_RECEIPT_DIR"] ?? "/data/receipts",
      });
    });
  }
}

/** Start one non-overlapping operations loop inside the single app process. */
export function startOperationsScheduler(db: Db): () => void {
  if (process.env["RAISE_DISABLE_SCHEDULER"] === "true") return () => undefined;
  const intervalMs = Number.parseInt(process.env["RAISE_OPS_INTERVAL_MS"] ?? "60000", 10);
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      await runOperationsTick(db);
    } finally {
      running = false;
    }
  };
  const initial = setTimeout(() => void tick(), 5_000);
  const timer = setInterval(() => void tick(), intervalMs);
  return () => {
    clearTimeout(initial);
    clearInterval(timer);
  };
}

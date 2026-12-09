import type { Db } from "../db/index.ts";
import { nowIso } from "../db/index.ts";
import { formatPence } from "../core/money.ts";
import { chapterName } from "./chapters.ts";
import type { PaymentRequest, SlaBreach } from "./requests.ts";
import { freezeTreasuryEmail } from "../ops/email-templates.ts";
import { resendConfigured, sendResendMail, type ResendResult } from "../ops/resend.ts";

/**
 * The notification outbox.
 *
 * The design's central operational fix: nobody should have to ask "is my
 * money coming?". A notification row is written by `queueNotification` in the
 * SAME transaction as the state change that caused it (submission, approval,
 * rejection, payment) — a mail outage can never lose the fact that something
 * happened, because the fact is a database row before it is ever an email.
 * `dispatchPending` is a separate step (called by the in-process scheduler, or by
 * hand) that tries to actually send whatever is still unsent. It never
 * throws: a bad address or a down mail server degrades to "still queued",
 * not a crash. Production transport is Resend's HTTPS API; SMTP is not part
 * of the release architecture.
 */

export type NotificationKind =
  | "submission_confirmation"
  | "national_approval_request"
  | "approval_outcome"
  | "payment_made"
  | "sla_breach_digest"
  | "operations_failure"
  | "chapter_invitation"
  | "training_reminder"
  | "chapter_case_update";

export type Notification = {
  readonly id: number;
  readonly kind: string;
  readonly toEmail: string;
  readonly subject: string;
  readonly body: string;
  readonly html: string;
  readonly templateVersion: string;
  readonly idempotencyKey: string;
  readonly providerId: string | undefined;
  readonly providerStatus: string;
  readonly requestId: number | undefined;
  readonly createdAt: string;
  readonly sentAt: string | undefined;
  readonly attempts: number;
  readonly lastError: string;
};

export const MAX_NOTIFICATION_DELIVERY_ATTEMPTS = 5;

export type QueueNotificationInput = {
  readonly kind: NotificationKind;
  readonly toEmail: string;
  readonly subject: string;
  readonly body: string;
  readonly requestId?: number;
  readonly invitationId?: number;
};

// ------------------------------------------------------------------ outbox

type RawNotificationRow = {
  id: number;
  kind: string;
  toEmail: string;
  subject: string;
  body: string;
  html: string;
  templateVersion: string;
  idempotencyKey: string | null;
  providerId: string | null;
  providerStatus: string;
  requestId: number | null;
  createdAt: string;
  sentAt: string | null;
  attempts: number;
  lastError: string;
};

function mapRow(row: RawNotificationRow): Notification {
  return {
    id: row.id,
    kind: row.kind,
    toEmail: row.toEmail,
    subject: row.subject,
    body: row.body,
    html: row.html,
    templateVersion: row.templateVersion,
    idempotencyKey: row.idempotencyKey ?? `treasury-notification-v1-${row.id}`,
    providerId: row.providerId ?? undefined,
    providerStatus: row.providerStatus,
    requestId: row.requestId ?? undefined,
    createdAt: row.createdAt,
    sentAt: row.sentAt ?? undefined,
    attempts: row.attempts,
    lastError: row.lastError,
  };
}

/**
 * Insert a notification row. Deliberately a single plain INSERT with no
 * transaction of its own, so callers already inside `transact(db, () => ...)`
 * (e.g. `approve`, `reject`, `markPaid` in requests.ts) can call this and
 * have the notification commit or roll back atomically with the state
 * change that produced it.
 */
export function queueNotification(db: Db, input: QueueNotificationInput): number {
  const frozen = freezeTreasuryEmail(input.subject, input.body);
  const result = db
    .prepare(
      `INSERT INTO notifications
         (kind,to_email,subject,body,html_body,template_version,request_id,invitation_id,created_at,attempts,last_error,provider_status)
       VALUES (?,?,?,?,?,?,?,?,?,0,'','queued')`,
    )
    .run(input.kind, input.toEmail, frozen.subject, frozen.text, frozen.html, frozen.templateVersion,
      input.requestId ?? null, input.invitationId ?? null, nowIso());
  const id = Number(result.lastInsertRowid);
  db.prepare("UPDATE notifications SET idempotency_key=? WHERE id=?").run(`treasury-notification-v1-${id}`, id);
  return id;
}

export function pendingNotifications(db: Db, limit = 50): Notification[] {
  suppressExpiredInvitationNotifications(db);
  const rows = db
    .prepare(
      `SELECT id,kind,to_email AS toEmail,subject,body,html_body AS html,
              template_version AS templateVersion,idempotency_key AS idempotencyKey,
              provider_id AS providerId,provider_status AS providerStatus,
              request_id AS requestId,created_at AS createdAt,sent_at AS sentAt,attempts,last_error AS lastError
       FROM notifications WHERE sent_at IS NULL AND suppressed_at IS NULL ORDER BY id ASC LIMIT ?`,
    )
    .all(limit) as unknown as RawNotificationRow[];
  return rows.map(mapRow);
}

export function suppressExpiredInvitationNotifications(db: Db, at = nowIso()): number {
  const result = db.prepare(
    `UPDATE notifications
        SET suppressed_at=?,suppression_reason='Invitation expired before delivery.',provider_status='suppressed'
      WHERE kind='chapter_invitation' AND sent_at IS NULL AND suppressed_at IS NULL
        AND invitation_id IN (
          SELECT id FROM chapter_invitations
           WHERE accepted_at IS NOT NULL OR revoked_at IS NOT NULL OR expires_at < ?
        )`,
  ).run(at, at);
  return Number(result.changes);
}

/**
 * Exponential retry schedule without another mutable timestamp column:
 * attempt 0 is immediate, then 1, 3, 7 and 15 minutes after queueing. Five
 * failed attempts pause the message until a Treasurer explicitly re-queues it.
 */
export function nextNotificationAttemptAt(notification: Notification): string | undefined {
  if (notification.attempts >= MAX_NOTIFICATION_DELIVERY_ATTEMPTS) return undefined;
  const created = Date.parse(notification.createdAt);
  if (!Number.isFinite(created)) return notification.createdAt;
  const delayMinutes = Math.max(0, 2 ** notification.attempts - 1);
  return new Date(created + delayMinutes * 60_000).toISOString();
}

function notificationsReadyForDelivery(db: Db, limit: number, at: string, invitationId?: number): Notification[] {
  const rows = db
    .prepare(
      `SELECT id,kind,to_email AS toEmail,subject,body,html_body AS html,
              template_version AS templateVersion,idempotency_key AS idempotencyKey,
              provider_id AS providerId,provider_status AS providerStatus,
              request_id AS requestId,created_at AS createdAt,sent_at AS sentAt,attempts,last_error AS lastError
         FROM notifications
        WHERE sent_at IS NULL
          AND (? IS NULL OR invitation_id = ?)
          AND suppressed_at IS NULL
          AND attempts < ?
          AND datetime(created_at, '+' ||
                CASE attempts WHEN 0 THEN 0 WHEN 1 THEN 1 WHEN 2 THEN 3 WHEN 3 THEN 7 ELSE 15 END ||
                ' minutes') <= datetime(?)
        ORDER BY id ASC
        LIMIT ?`,
    )
    .all(invitationId ?? null, invitationId ?? null, MAX_NOTIFICATION_DELIVERY_ATTEMPTS, at, limit) as unknown as RawNotificationRow[];
  return rows.map(mapRow);
}

/** Re-open only a paused, unsent message; the next scheduler tick may send it. */
export function retryNotification(db: Db, id: number): boolean {
  const result = db
    .prepare(
      `UPDATE notifications
          SET attempts = 0, last_error = ''
        WHERE id = ? AND sent_at IS NULL AND attempts >= ?`,
    )
    .run(id, MAX_NOTIFICATION_DELIVERY_ATTEMPTS);
  return Number(result.changes) === 1;
}

export function markSent(db: Db, id: number, result?: ResendResult): void {
  db.prepare(`UPDATE notifications SET sent_at=?,provider_id=COALESCE(?,provider_id),provider_status=? WHERE id=?`)
    .run(nowIso(), result?.providerId ?? null, result?.providerStatus ?? "sent", id);
}

export function markFailed(db: Db, id: number, error: string): void {
  db.prepare(`UPDATE notifications SET attempts = attempts + 1, last_error = ? WHERE id = ?`).run(error, id);
}

/**
 * Turn anything a transport can throw into a useful, non-empty outbox error.
 *
 * Node's multi-address network connector rejects with an `AggregateError`
 * whose own `message` is often the empty string. Looking only at
 * `error.message` can make a provider/network failure appear as if it had
 * never been attempted, even while the attempt counter keeps climbing.
 * Preserve the nested network errors (which contain diagnostics such as
 * `ENETUNREACH` or `ETIMEDOUT`) without ever serialising the whole object.
 */
function deliveryErrorMessage(error: unknown, depth = 0): string {
  if (depth > 3) return "Delivery failed (nested error limit reached)";
  if (error instanceof AggregateError) {
    const nested = error.errors
      .map((item) => deliveryErrorMessage(item, depth + 1))
      .filter((message, index, messages) => message !== "" && messages.indexOf(message) === index);
    const own = error.message.trim();
    if (own !== "" && nested.length > 0) return `${own}: ${nested.join("; ")}`;
    if (own !== "") return own;
    if (nested.length > 0) return `${error.name || "AggregateError"}: ${nested.join("; ")}`;
    return error.name || "AggregateError";
  }
  if (error instanceof Error) {
    const message = error.message.trim();
    if (message !== "") return message;
    const code = (error as Error & { readonly code?: unknown }).code;
    if (typeof code === "string" && code.trim() !== "") return `${error.name || "Error"} (${code})`;
    return error.name || "Error";
  }
  const rendered = String(error).trim();
  return rendered === "" ? "Unknown delivery error" : rendered;
}

export type SendFn = (notification: Notification) => Promise<void | ResendResult>;

export type DispatchSummary = {
  readonly sent: number;
  readonly failed: number;
  /** Left untouched because Resend is disabled/unavailable, backoff is active, or delivery is paused. */
  readonly skipped: number;
};

/**
 * Try to send every pending notification.
 *
 * `send` is injectable so this is testable without ever opening a socket: a
 * test passes a stub that records calls or throws, and asserts on the
 * resulting row state. When called with no `send` (the real, production
 * path), it uses Resend's HTTPS API. Until both secure provider configuration
 * and the explicit delivery switch exist, it logs once and leaves every row
 * exactly as it was rather than burning through retry attempts.
 */
const inFlight = new WeakMap<Db, Set<number>>();
export async function dispatchPending(db: Db, send?: SendFn, limit = 50, at = nowIso(), invitationId?: number): Promise<DispatchSummary> {
  const allPending = pendingNotifications(db, limit);

  if (send === undefined && !resendConfigured()) {
    if (allPending.length > 0) {
      console.log(
        `[notifications] Resend delivery is disabled or not configured — ${allPending.length} notification(s) remain queued, unsent.`,
      );
    }
    return { sent: 0, failed: 0, skipped: allPending.length };
  }

  const pending = notificationsReadyForDelivery(db, limit, at, invitationId);

  const doSend: SendFn =
    send ??
    ((notification) => sendResendMail({
      to: notification.toEmail,
      subject: notification.subject,
      text: notification.body,
      html: notification.html,
      idempotencyKey: notification.idempotencyKey,
    }));

  let sent = 0;
  let failed = 0;
  const sending = inFlight.get(db) ?? new Set<number>();
  inFlight.set(db, sending);
  for (const notification of pending) {
    if (sending.has(notification.id)) continue;
    sending.add(notification.id);
    try {
      const result = await doSend(notification);
      markSent(db, notification.id, result ?? undefined);
      sent += 1;
    } catch (error) {
      const message = deliveryErrorMessage(error).slice(0, 4_000);
      markFailed(db, notification.id, message);
      if (send === undefined) {
        console.error(
          `[notifications] ${notification.kind} delivery failed: ${message.replaceAll(
            /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu,
            "[email hidden]",
          )}`,
        );
      }
      failed += 1;
    } finally { sending.delete(notification.id); }
  }
  return { sent, failed, skipped: Math.max(0, allPending.length - pending.length) };
}

// -------------------------------------------------------------- composers

export type ComposedMessage = { readonly subject: string; readonly body: string };

function greet(name: string): string {
  return name.trim() === "" ? "Hi," : `Hi ${name.trim()},`;
}

/**
 * To the requester, the moment a request is submitted, quoting the request
 * ref. Without an acknowledgement like this, a claimant has no way to know a
 * claim arrived, and "is my money coming?" chasing is the predictable result.
 */
export function submissionConfirmation(request: PaymentRequest): ComposedMessage {
  const subject = `Request ${request.ref} received — ${formatPence(request.amountPence)}`;
  const body = [
    greet(request.requesterName),
    "",
    `Your payment request ${request.ref} for ${formatPence(request.amountPence)} (${request.purpose}) has been ` +
      `received for ${chapterName(request.chapterId)} and is now under review.`,
    "",
    `You'll get another email as soon as it's approved, rejected, or paid — you shouldn't need to chase this.`,
    "",
    `Warm regards,`,
    `Raise Treasury`,
  ].join("\n");
  return { subject, body };
}

/**
 * To the other national officer, when a request is at or above the threshold.
 * Includes the amount, chapter, purpose, and a link straight to the request.
 */
export function nationalApprovalRequest(
  request: PaymentRequest,
  options: { readonly requestUrl: string; readonly thresholdPence?: number },
): ComposedMessage {
  const subject = `National approval needed: ${request.ref} — ${formatPence(request.amountPence)}`;
  const body = [
    `A payment request is at or above ${options.thresholdPence === undefined ? "the second-approval threshold" : formatPence(options.thresholdPence)} and needs one Treasurer approval and one President approval.`,
    "",
    `Request:  ${request.ref}`,
    `Amount:   ${formatPence(request.amountPence)}`,
    `Chapter:  ${chapterName(request.chapterId)}`,
    `Purpose:  ${request.purpose}`,
    "",
    `Review and approve here: ${options.requestUrl}`,
    "",
    `Warm regards,`,
    `Raise Treasury`,
  ].join("\n");
  return { subject, body };
}

/**
 * To the requester, on approval or rejection. A rejection MUST carry the
 * reason — that's what request.rejectedReason holds, and it is the requester
 * who reads it.
 */
export function approvalOutcome(request: PaymentRequest, outcome: "approved" | "rejected"): ComposedMessage {
  if (outcome === "rejected") {
    const reason = request.rejectedReason.trim() === "" ? "No reason was recorded." : request.rejectedReason.trim();
    const subject = `Request ${request.ref} was rejected`;
    const body = [
      greet(request.requesterName),
      "",
      `Your payment request ${request.ref} for ${formatPence(request.amountPence)} (${request.purpose}) was rejected.`,
      "",
      `Reason: ${reason}`,
      "",
      `If you think this is a mistake, reply to this email or contact the national team.`,
      "",
      `Warm regards,`,
      `Raise Treasury`,
    ].join("\n");
    return { subject, body };
  }

  const subject = `Request ${request.ref} was approved`;
  const body = [
    greet(request.requesterName),
    "",
    `Your payment request ${request.ref} for ${formatPence(request.amountPence)} (${request.purpose}) has been ` +
      `approved and is queued for payment.`,
    "",
    `Warm regards,`,
    `Raise Treasury`,
  ].join("\n");
  return { subject, body };
}

/** To the requester, once the treasurer has actually paid the money out. */
export function paymentMade(request: PaymentRequest): ComposedMessage {
  const subject = `Request ${request.ref} has been paid`;
  const paidOn = request.paidOn ?? "an unrecorded date";
  const reference = request.paidReference.trim() === "" ? "" : `, reference ${request.paidReference}`;
  const body = [
    greet(request.requesterName),
    "",
    `${formatPence(request.amountPence)} for ${request.ref} (${request.purpose}) was paid on ${paidOn}${reference}.`,
    "",
    `Warm regards,`,
    `Raise Treasury`,
  ].join("\n");
  return { subject, body };
}

/**
 * To the treasurer: every approved-but-unpaid request older than the
 * `sla.approved_unpaid_days` setting. This is the nag that replaces "the
 * dashboard shows a breach and sends nothing" — with the default 7-day SLA, a
 * claim approved and left unpaid triggers this on day 8.
 */
export function slaBreachDigest(breaches: readonly SlaBreach[], slaDays: number): ComposedMessage {
  const subject =
    breaches.length === 0
      ? `No approved-unpaid requests are over the ${slaDays}-day SLA`
      : `${breaches.length} approved request(s) unpaid past the ${slaDays}-day SLA`;

  if (breaches.length === 0) {
    return { subject, body: `Every approved request is within the ${slaDays}-day payment SLA.\n\nWarm regards,\nRaise Treasury` };
  }

  const lines = breaches.map(
    (breach) =>
      `- ${breach.ref}: ${formatPence(breach.amountPence)} for ${chapterName(breach.chapterId)}, approved ` +
      `${breach.daysApproved} day(s) ago (${breach.purpose})`,
  );
  const body = [
    `The following requests were approved but are still unpaid, past the ${slaDays}-day SLA:`,
    "",
    ...lines,
    "",
    `Pay them, or find out why they're stuck.`,
    "",
    `Warm regards,`,
    `Raise Treasury`,
  ].join("\n");
  return { subject, body };
}

import type { Db } from "../db/index.ts";
import { getSetting } from "./settings.ts";
import {
  approvalOutcome,
  nationalApprovalRequest,
  paymentMade,
  queueNotification,
  submissionConfirmation,
  slaBreachDigest,
} from "./notifications.ts";
// Type-only, so this import is erased at runtime and `requests.ts` can import
// this module back without creating a load-order cycle.
import type { PaymentRequest, SlaBreach } from "./requests.ts";
import { getIntegerSetting, getPenceSetting } from "./settings.ts";

/**
 * Where the request workflow meets the outbox.
 *
 * This lives beside `requests.ts` rather than inside it so the state machine
 * stays a pure set of transitions with no opinion about email. Every function
 * here is called from within the caller's transaction, so a queued
 * notification and the state change that caused it commit together or not at
 * all — the President being asked to approve something is not a fact that may
 * be lost to a mail outage.
 *
 * Nothing here sends anything. `dispatchPending` does that, later, separately.
 */

/** Who receives the second-signature request: active President accounts. */
export function presidentEmails(db: Db): string[] {
  const rows = db
    .prepare("SELECT email FROM users WHERE role = 'president' AND active = 1 ORDER BY email")
    .all() as unknown as { email: string }[];
  return rows.map((row) => row.email);
}

export function treasurerEmails(db: Db): string[] {
  const rows = db
    .prepare("SELECT email FROM users WHERE role = 'treasurer' AND active = 1 ORDER BY email")
    .all() as unknown as { email: string }[];
  return rows.map((row) => row.email);
}

function baseUrl(db: Db): string {
  const configured = (process.env["RAISE_PUBLIC_URL"] ?? "").trim();
  if (configured !== "") {
    try {
      const url = new URL(configured);
      if (url.protocol === "https:") return url.origin;
    } catch { /* readiness rejects an invalid production origin */ }
  }
  try {
    return getSetting(db, "app.base_url").replace(/\/+$/, "");
  } catch {
    return "";
  }
}

export function requestUrl(db: Db, request: PaymentRequest): string {
  return `${baseUrl(db)}/requests/${request.id}`;
}

/** Confirm to the requester, and ask the President when the threshold applies. */
export function onSubmitted(db: Db, request: PaymentRequest, needsSecondApproval: boolean): void {
  if (request.requesterEmail !== "") {
    const message = submissionConfirmation(request);
    queueNotification(db, {
      kind: "submission_confirmation",
      toEmail: request.requesterEmail,
      requestId: request.id,
      ...message,
    });
  }

  if (!needsSecondApproval) return;
  const message = nationalApprovalRequest(request, {
    requestUrl: requestUrl(db, request),
    thresholdPence: getPenceSetting(db, "approval.director_threshold_pence"),
  });
  for (const email of presidentEmails(db)) {
    queueNotification(db, { kind: "national_approval_request", toEmail: email, requestId: request.id, ...message });
  }
}

export function onApproved(db: Db, request: PaymentRequest): void {
  if (request.requesterEmail === "") return;
  const message = approvalOutcome(request, "approved");
  queueNotification(db, { kind: "approval_outcome", toEmail: request.requesterEmail, requestId: request.id, ...message });
}

export function onRejected(db: Db, request: PaymentRequest): void {
  if (request.requesterEmail === "") return;
  const message = approvalOutcome(request, "rejected");
  queueNotification(db, { kind: "approval_outcome", toEmail: request.requesterEmail, requestId: request.id, ...message });
}

export function onPaid(db: Db, request: PaymentRequest): void {
  if (request.requesterEmail === "") return;
  const message = paymentMade(request);
  queueNotification(db, { kind: "payment_made", toEmail: request.requesterEmail, requestId: request.id, ...message });
}

/**
 * The 7-day nag. An approved claim that nothing chases can sit unpaid
 * indefinitely; this is the thing that chases it. Run it from
 * the daily in-process scheduler (or manually with `node src/cli.ts nag`).
 */
export function queueSlaDigest(db: Db, breaches: readonly SlaBreach[]): number {
  if (breaches.length === 0) return 0;

  const slaDays = getIntegerSetting(db, "sla.approved_unpaid_days");
  const message = slaBreachDigest(breaches, slaDays);

  let queued = 0;
  for (const email of treasurerEmails(db)) {
    const today = new Date().toISOString().slice(0, 10);
    const existing = db
      .prepare(
        `SELECT 1 FROM notifications
          WHERE kind = 'sla_breach_digest' AND to_email = ? AND substr(created_at, 1, 10) = ? LIMIT 1`,
      )
      .get(email, today);
    if (existing !== undefined) continue;
    queueNotification(db, { kind: "sla_breach_digest", toEmail: email, ...message });
    queued += 1;
  }
  return queued;
}

import type { Db } from "../db/index.ts";
import { nowIso, transact } from "../db/index.ts";
import { onApproved, onPaid, onRejected, onSubmitted } from "./request-notifications.ts";
import { daysBetween } from "../core/dates.ts";
import { formatPence } from "../core/money.ts";
import { getBooleanSetting, getIntegerSetting, getPenceSetting } from "./settings.ts";

/**
 * The payment request state machine.
 *
 * submitted -> under_review -> approved -> paid -> bank_matched
 * exits at any point before payment: rejected (with a reason) or cancelled.
 *
 * Every transition is a plain function over the database: it validates the
 * current status, applies the change, and appends a row to `request_events`.
 * That table is the approval trail. A form-and-spreadsheet workflow typically
 * has no request id, no enforced order and an approval column that nobody is
 * forced to fill in; this file exists to make an unrecorded approval
 * structurally impossible.
 *
 * Money only ever moves at `matchToBank`. `markPaid` records that a bank
 * transfer was made, but it cannot yet know which bank CSV row it will show
 * up as — so it posts nothing. The ledger entry (and the fund/category
 * split) is created once the bank import actually produces a matching row.
 */

export const REQUEST_STATUSES = [
  "submitted",
  "under_review",
  "approved",
  "paid",
  "bank_matched",
  "rejected",
  "cancelled",
] as const;

export type RequestStatus = (typeof REQUEST_STATUSES)[number];

export const STATUS_LABELS: Record<RequestStatus, string> = {
  submitted: "Submitted",
  under_review: "Under review",
  approved: "Approved",
  paid: "Paid",
  bank_matched: "Bank-matched",
  rejected: "Rejected",
  cancelled: "Cancelled",
};

export function isRequestStatus(value: string): value is RequestStatus {
  return (REQUEST_STATUSES as readonly string[]).includes(value);
}

export type PaymentRequest = {
  readonly id: number;
  readonly ref: string;
  readonly chapterId: string;
  readonly submittedAt: string;
  readonly requesterName: string;
  readonly requesterEmail: string;
  readonly payeeId: number | undefined;
  readonly paymentDestinationVersionId: number | undefined;
  readonly paymentDestinationRequired: boolean;
  readonly amountPence: number;
  readonly purpose: string;
  readonly receiptUrl: string;
  readonly receiptSha256: string;
  readonly receiptId: number | undefined;
  readonly receiptJudgement: ReceiptJudgement;
  readonly receiptJudgementReasons: string;
  readonly receiptWarningAcknowledgedAt: string | undefined;
  readonly receiptWarningExplanation: string;
  readonly receiptOverrideBy: string;
  readonly receiptOverrideAt: string | undefined;
  readonly receiptOverrideReason: string;
  readonly budgetLineId: number | undefined;
  readonly status: RequestStatus;
  readonly approvedBy: string;
  readonly approvedAt: string | undefined;
  readonly directorApprovedBy: string;
  readonly directorApprovedAt: string | undefined;
  readonly firstApprovalUserId: number | undefined;
  readonly secondApprovalUserId: number | undefined;
  readonly rejectedReason: string;
  readonly paidOn: string | undefined;
  readonly paidReference: string;
  readonly bankTransactionId: number | undefined;
  readonly notes: string;
};

export const RECEIPT_JUDGEMENTS = ["looks_valid", "manual_review", "likely_not_receipt"] as const;
export type ReceiptJudgement = (typeof RECEIPT_JUDGEMENTS)[number];

export type ApprovalActor = {
  readonly userId: number;
  readonly role: "treasurer" | "president";
  readonly label: string;
  readonly authMethod: "google" | "password";
};

export type RequestEvent = {
  readonly id: number;
  readonly requestId: number;
  readonly at: string;
  readonly actor: string;
  readonly fromStatus: string;
  readonly toStatus: string;
  readonly note: string;
};

export type DuplicateWarning = {
  readonly requestId: number;
  readonly ref: string;
  readonly reason: string;
};

export type SubmitRequestInput = {
  readonly chapterId: string;
  readonly requesterName: string;
  readonly requesterEmail?: string;
  readonly payeeId?: number;
  readonly paymentDestinationVersionId?: number;
  /** Production chapter submissions must freeze a complete private destination. */
  readonly paymentDestinationRequired?: boolean;
  readonly amountPence: number;
  readonly purpose: string;
  readonly receiptUrl?: string;
  readonly receiptSha256?: string;
  readonly receiptId?: number;
  readonly receiptJudgement?: ReceiptJudgement;
  readonly receiptJudgementReasons?: string;
  readonly receiptWarningAcknowledged?: boolean;
  readonly receiptWarningExplanation?: string;
  /** Defaults to now. Exposed for reconstruction/backfill and tests. */
  readonly submittedAt?: string;
};

export type SubmitRequestResult = {
  readonly id: number;
  readonly ref: string;
  readonly duplicateWarnings: readonly DuplicateWarning[];
};

export type RequestFilter = {
  readonly status?: RequestStatus;
  readonly chapterId?: string;
};

export type CheckDuplicatesInput = {
  readonly payeeId: number | undefined;
  readonly amountPence: number;
  readonly submittedAt: string;
  readonly receiptSha256: string | undefined;
  /** Who is claiming. Matched when there is no payee record yet. */
  readonly requesterName?: string | undefined;
  readonly requesterEmail?: string | undefined;
  readonly excludeRequestId?: number;
};

export type SlaBreach = PaymentRequest & { readonly daysApproved: number };

// -------------------------------------------------------------- row mapping

const REQUEST_COLUMNS = `
  id, ref, chapter_id AS chapterId, submitted_at AS submittedAt, requester_name AS requesterName,
  requester_email AS requesterEmail, payee_id AS payeeId,
  payment_destination_version_id AS paymentDestinationVersionId,
  payment_destination_required AS paymentDestinationRequired,
  amount_pence AS amountPence, purpose,
  receipt_url AS receiptUrl, receipt_sha256 AS receiptSha256, receipt_id AS receiptId, budget_line_id AS budgetLineId, status, approved_by AS approvedBy,
  receipt_judgement AS receiptJudgement, receipt_judgement_reasons AS receiptJudgementReasons,
  receipt_warning_acknowledged_at AS receiptWarningAcknowledgedAt,
  receipt_warning_explanation AS receiptWarningExplanation,
  receipt_override_by AS receiptOverrideBy, receipt_override_at AS receiptOverrideAt,
  receipt_override_reason AS receiptOverrideReason,
  approved_at AS approvedAt, director_approved_by AS directorApprovedBy,
  director_approved_at AS directorApprovedAt, first_approval_user_id AS firstApprovalUserId,
  second_approval_user_id AS secondApprovalUserId, rejected_reason AS rejectedReason, paid_on AS paidOn,
  paid_reference AS paidReference, bank_transaction_id AS bankTransactionId, notes
`;

type RawRequestRow = {
  id: number;
  ref: string;
  chapterId: string;
  submittedAt: string;
  requesterName: string;
  requesterEmail: string;
  payeeId: number | null;
  paymentDestinationVersionId: number | null;
  paymentDestinationRequired: number;
  amountPence: number;
  purpose: string;
  receiptUrl: string;
  receiptSha256: string;
  receiptId: number | null;
  receiptJudgement: string;
  receiptJudgementReasons: string;
  receiptWarningAcknowledgedAt: string | null;
  receiptWarningExplanation: string;
  receiptOverrideBy: string;
  receiptOverrideAt: string | null;
  receiptOverrideReason: string;
  budgetLineId: number | null;
  status: string;
  approvedBy: string;
  approvedAt: string | null;
  directorApprovedBy: string;
  directorApprovedAt: string | null;
  firstApprovalUserId: number | null;
  secondApprovalUserId: number | null;
  rejectedReason: string;
  paidOn: string | null;
  paidReference: string;
  bankTransactionId: number | null;
  notes: string;
};

function mapRequestRow(row: RawRequestRow): PaymentRequest {
  return {
    id: row.id,
    ref: row.ref,
    chapterId: row.chapterId,
    submittedAt: row.submittedAt,
    requesterName: row.requesterName,
    requesterEmail: row.requesterEmail,
    payeeId: row.payeeId ?? undefined,
    paymentDestinationVersionId: row.paymentDestinationVersionId ?? undefined,
    paymentDestinationRequired: row.paymentDestinationRequired === 1,
    amountPence: row.amountPence,
    purpose: row.purpose,
    receiptUrl: row.receiptUrl,
    receiptSha256: row.receiptSha256,
    receiptId: row.receiptId ?? undefined,
    receiptJudgement: row.receiptJudgement as ReceiptJudgement,
    receiptJudgementReasons: row.receiptJudgementReasons,
    receiptWarningAcknowledgedAt: row.receiptWarningAcknowledgedAt ?? undefined,
    receiptWarningExplanation: row.receiptWarningExplanation,
    receiptOverrideBy: row.receiptOverrideBy,
    receiptOverrideAt: row.receiptOverrideAt ?? undefined,
    receiptOverrideReason: row.receiptOverrideReason,
    budgetLineId: row.budgetLineId ?? undefined,
    status: row.status as RequestStatus,
    approvedBy: row.approvedBy,
    approvedAt: row.approvedAt ?? undefined,
    directorApprovedBy: row.directorApprovedBy,
    directorApprovedAt: row.directorApprovedAt ?? undefined,
    firstApprovalUserId: row.firstApprovalUserId ?? undefined,
    secondApprovalUserId: row.secondApprovalUserId ?? undefined,
    rejectedReason: row.rejectedReason,
    paidOn: row.paidOn ?? undefined,
    paidReference: row.paidReference,
    bankTransactionId: row.bankTransactionId ?? undefined,
    notes: row.notes,
  };
}

// ------------------------------------------------------------------ lookups

export function getRequest(db: Db, id: number): PaymentRequest | undefined {
  const row = db.prepare(`SELECT ${REQUEST_COLUMNS} FROM payment_requests WHERE id = ?`).get(id) as unknown as
    | RawRequestRow
    | undefined;
  return row === undefined ? undefined : mapRequestRow(row);
}

function requireRequest(db: Db, id: number): PaymentRequest {
  const request = getRequest(db, id);
  if (request === undefined) throw new Error(`No such payment request ${id}.`);
  return request;
}

export function listRequests(db: Db, filter: RequestFilter = {}): PaymentRequest[] {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter.status !== undefined) {
    clauses.push("status = ?");
    params.push(filter.status);
  }
  if (filter.chapterId !== undefined) {
    clauses.push("chapter_id = ?");
    params.push(filter.chapterId);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .prepare(`SELECT ${REQUEST_COLUMNS} FROM payment_requests ${where} ORDER BY submitted_at DESC, id DESC`)
    .all(...params) as unknown as RawRequestRow[];
  return rows.map(mapRequestRow);
}

export function setRequestBudgetLine(db:Db,id:number,budgetLineId:number):void{const request=requireRequest(db,id);const line=db.prepare(`SELECT bl.id,bl.chapter_id AS chapterId,bl.kind FROM budget_lines bl WHERE bl.id=?`).get(budgetLineId) as {id:number;chapterId:string|null;kind:string}|undefined;if(line===undefined||line.kind!=="cost"||line.chapterId!==request.chapterId)throw new Error("Choose a spending pot for the same chapter.");db.prepare(`UPDATE payment_requests SET budget_line_id=? WHERE id=?`).run(budgetLineId,id);}

export function listRequestEvents(db: Db, requestId: number): RequestEvent[] {
  return db
    .prepare(
      `SELECT id, request_id AS requestId, at, actor, from_status AS fromStatus, to_status AS toStatus, note
       FROM request_events WHERE request_id = ? ORDER BY id ASC`,
    )
    .all(requestId) as unknown as RequestEvent[];
}

// -------------------------------------------------------------------- ref

/**
 * "REQ-2026-0007": a stable, human-readable id, so the treasurer can match a
 * reimbursement to the bank row that paid it.
 */
function nextRef(db: Db, submittedAt: string): string {
  const year = submittedAt.slice(0, 4);
  const prefix = `REQ-${year}-`;
  const rows = db.prepare(`SELECT ref FROM payment_requests WHERE ref LIKE ?`).all(`${prefix}%`) as unknown as {
    ref: string;
  }[];

  let max = 0;
  for (const row of rows) {
    const n = Number.parseInt(row.ref.slice(prefix.length), 10);
    if (Number.isInteger(n) && n > max) max = n;
  }
  return `${prefix}${String(max + 1).padStart(4, "0")}`;
}

// --------------------------------------------------------------- settings

export function requiresDirectorApproval(db: Db, amountPence: number): boolean {
  return amountPence >= getPenceSetting(db, "approval.director_threshold_pence");
}

function isSelfApproval(request: PaymentRequest, actor: string): boolean {
  const normalisedActor = actor.trim().toLowerCase();
  if (normalisedActor === "") return false;
  const bracketedEmail = /<([^<>]+)>$/.exec(normalisedActor)?.[1]?.trim();
  const email = request.requesterEmail.trim().toLowerCase();
  const name = request.requesterName.trim().toLowerCase();
  return (
    (email !== "" && (email === normalisedActor || email === bracketedEmail)) ||
    (name !== "" && (name === normalisedActor || normalisedActor.startsWith(`${name} <`)))
  );
}

function assertNotSelfApproval(db: Db, request: PaymentRequest, actor: string): void {
  if (getBooleanSetting(db, "approval.self_approval_blocked") && isSelfApproval(request, actor)) {
    throw new Error(
      `${actor} cannot approve request ${request.ref}: self-approval is blocked by the ` +
        `"approval.self_approval_blocked" setting, because they are also the requester. ` +
        `Route this to the other national officer instead.`,
    );
  }
}

function actorIdentity(actor: string): string {
  const normalised = actor.trim().toLowerCase();
  return /<([^<>]+)>$/.exec(normalised)?.[1]?.trim() ?? normalised;
}

function sameActor(left: string, right: string): boolean {
  return left.trim() !== "" && right.trim() !== "" && actorIdentity(left) === actorIdentity(right);
}

function assertPaymentDestinationReady(db: Db, request: PaymentRequest): void {
  if (!request.paymentDestinationRequired) return;
  if (request.paymentDestinationVersionId === undefined) {
    throw new Error(`Cannot approve or pay ${request.ref}: the immutable payment destination is missing.`);
  }
  const row = db.prepare(
    "SELECT bank_details_encrypted AS bankDetails FROM payment_destination_versions WHERE id=?",
  ).get(request.paymentDestinationVersionId) as { bankDetails: Uint8Array | null } | undefined;
  if (row === undefined || row.bankDetails === null) {
    throw new Error(`Cannot approve or pay ${request.ref}: complete retained payment details are unavailable.`);
  }
}

function assertReceiptReady(request: PaymentRequest): void {
  if (request.receiptJudgement !== "likely_not_receipt") return;
  if (request.receiptWarningAcknowledgedAt === undefined || request.receiptWarningExplanation.trim() === "") {
    throw new Error(`Cannot approve ${request.ref}: the claimant did not acknowledge and explain the receipt warning.`);
  }
  if (request.receiptOverrideAt === undefined || request.receiptOverrideReason.trim() === "") {
    throw new Error(`Cannot approve ${request.ref}: record a reasoned receipt override first.`);
  }
}

function assertLiveApprovalActor(db: Db, actor: ApprovalActor): void {
  if (actor.authMethod !== "google") {
    throw new Error("Payment approvals require a current Treasury Google sign-in; password recovery sessions cannot approve.");
  }
  const user = db.prepare("SELECT role,active FROM users WHERE id=?").get(actor.userId) as
    | { role: string; active: number }
    | undefined;
  if (user === undefined || user.active !== 1 || user.role !== actor.role) {
    throw new Error("Your live Treasury officer assignment no longer permits this approval. Sign in again.");
  }
}

// ------------------------------------------------------------- duplicates

/**
 * The duplicate-payment guard: the
 * same payee paid the same amount within the configured window, or a receipt
 * file whose hash has been seen before. Returns warnings; it never blocks
 * submission — the treasurer decides what to do with them.
 */
export function checkDuplicates(db: Db, input: CheckDuplicatesInput): DuplicateWarning[] {
  const warnings: DuplicateWarning[] = [];
  const windowDays = getIntegerSetting(db, "duplicate_guard.window_days");
  const submittedDate = input.submittedAt.slice(0, 10);

  if (input.payeeId !== undefined) {
    const rows = db
      .prepare(
        `SELECT id, ref, submitted_at AS submittedAt
         FROM payment_requests
         WHERE payee_id = ? AND amount_pence = ? AND status NOT IN ('rejected', 'cancelled')`,
      )
      .all(input.payeeId, input.amountPence) as unknown as { id: number; ref: string; submittedAt: string }[];

    for (const row of rows) {
      if (input.excludeRequestId !== undefined && row.id === input.excludeRequestId) continue;
      const days = Math.abs(daysBetween(submittedDate, row.submittedAt.slice(0, 10)));
      if (days <= windowDays) {
        warnings.push({
          requestId: row.id,
          ref: row.ref,
          reason:
            `Same payee and amount (${formatPence(input.amountPence)}) as ${row.ref}, ${days} day(s) apart ` +
            `— check this is not the same claim submitted twice.`,
        });
      }
    }
  }

  // The requester themselves, matched on email if we have one and name if we
  // do not. A claim submitted through the chapter portal can have no payee
  // record yet and no receipt hash, so the duplicate check also uses the
  // requester's identity; otherwise it would have nothing to compare.
  const identity = normaliseIdentity(input.requesterEmail) ?? normaliseIdentity(input.requesterName);
  if (identity !== undefined) {
    const rows = db
      .prepare(
        `SELECT id, ref, submitted_at AS submittedAt, requester_name AS requesterName
         FROM payment_requests
         WHERE amount_pence = ?
           AND status NOT IN ('rejected', 'cancelled')
           AND (
             (TRIM(LOWER(requester_email)) <> '' AND TRIM(LOWER(requester_email)) = ?)
             OR (TRIM(LOWER(requester_email)) = '' AND TRIM(LOWER(requester_name)) = ?)
           )`,
      )
      .all(input.amountPence, identity, identity) as unknown as {
      id: number;
      ref: string;
      submittedAt: string;
      requesterName: string;
    }[];

    for (const row of rows) {
      if (input.excludeRequestId !== undefined && row.id === input.excludeRequestId) continue;
      if (warnings.some((warning) => warning.requestId === row.id)) continue;
      const days = Math.abs(daysBetween(submittedDate, row.submittedAt.slice(0, 10)));
      if (days <= windowDays) {
        warnings.push({
          requestId: row.id,
          ref: row.ref,
          reason:
            `Same requester and amount (${formatPence(input.amountPence)}) as ${row.ref}, ${days} day(s) apart ` +
            `— check this is not the same claim submitted twice.`,
        });
      }
    }
  }

  if (input.receiptSha256 !== undefined && input.receiptSha256 !== "") {
    const rows = db
      .prepare(`SELECT id, ref FROM payment_requests WHERE receipt_sha256 = ? AND status NOT IN ('rejected', 'cancelled')`)
      .all(input.receiptSha256) as unknown as { id: number; ref: string }[];

    for (const row of rows) {
      if (input.excludeRequestId !== undefined && row.id === input.excludeRequestId) continue;
      if (warnings.some((warning) => warning.requestId === row.id)) continue;
      warnings.push({ requestId: row.id, ref: row.ref, reason: `Identical receipt file already used on ${row.ref}.` });
    }
  }

  return warnings;
}

// ---------------------------------------------------------------- submit

export function submitRequest(db: Db, input: SubmitRequestInput): SubmitRequestResult {
  if (!Number.isInteger(input.amountPence) || input.amountPence <= 0) {
    throw new Error(`A payment request amount must be a positive whole number of pence; got ${input.amountPence}.`);
  }
  if (input.requesterName.trim() === "") throw new Error("A payment request needs a requester name.");
  if (input.purpose.trim() === "") throw new Error("A payment request needs a purpose.");
  const receiptJudgement = input.receiptJudgement ?? "manual_review";
  if (!(RECEIPT_JUDGEMENTS as readonly string[]).includes(receiptJudgement)) {
    throw new Error("A payment request has an invalid receipt judgement.");
  }
  const paymentDestinationRequired = input.paymentDestinationRequired === true;
  if (paymentDestinationRequired && input.paymentDestinationVersionId === undefined) {
    throw new Error("Complete payment details are required before submitting a reimbursement.");
  }
  if (input.paymentDestinationVersionId !== undefined) {
    const destination = db.prepare("SELECT payee_id AS payeeId FROM payment_destination_versions WHERE id=?").get(
      input.paymentDestinationVersionId,
    ) as { payeeId: number } | undefined;
    if (destination === undefined) throw new Error("The selected payment destination no longer exists.");
    if (input.payeeId !== undefined && destination.payeeId !== input.payeeId) {
      throw new Error("The payment profile and frozen destination do not match.");
    }
  }
  const warningExplanation = (input.receiptWarningExplanation ?? "").trim();
  const warningRequired = receiptJudgement !== "looks_valid";
  if (warningRequired && paymentDestinationRequired && input.receiptWarningAcknowledged !== true) {
    throw new Error("Review and acknowledge the receipt warning before final submission.");
  }
  if (receiptJudgement === "likely_not_receipt" && paymentDestinationRequired && warningExplanation === "") {
    throw new Error("Explain why this document should still be reviewed before final submission.");
  }
  if (input.receiptUrl !== undefined && input.receiptUrl.trim() !== "") {
    let receiptUrl: URL;
    try {
      receiptUrl = new URL(input.receiptUrl);
    } catch {
      throw new Error("A receipt link must be a complete HTTPS address.");
    }
    if (receiptUrl.protocol !== "https:") throw new Error("A receipt link must use HTTPS.");
  }

  return transact(db, () => {
    const submittedAt = input.submittedAt ?? nowIso();
    const duplicateWarnings = checkDuplicates(db, {
      payeeId: input.payeeId,
      amountPence: input.amountPence,
      submittedAt,
      receiptSha256: input.receiptSha256,
      requesterName: input.requesterName,
      requesterEmail: input.requesterEmail,
    });

    const ref = nextRef(db, submittedAt);
    const result = db
      .prepare(
        `INSERT INTO payment_requests
           (ref, chapter_id, submitted_at, requester_name, requester_email, payee_id,
            payment_destination_version_id, payment_destination_required, amount_pence, purpose,
            receipt_url, receipt_sha256, receipt_id, status, approved_by, approved_at, director_approved_by,
            director_approved_at, rejected_reason, paid_on, paid_reference, bank_transaction_id, notes,
            receipt_judgement, receipt_judgement_reasons, receipt_warning_acknowledged_at,
            receipt_warning_explanation)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'submitted', '', NULL, '', NULL, '', NULL, '', NULL, '', ?, ?, ?, ?)`,
      )
      .run(
        ref,
        input.chapterId,
        submittedAt,
        input.requesterName,
        input.requesterEmail ?? "",
        input.payeeId ?? null,
        input.paymentDestinationVersionId ?? null,
        paymentDestinationRequired ? 1 : 0,
        input.amountPence,
        input.purpose,
        input.receiptUrl ?? "",
        input.receiptSha256 ?? "",
        input.receiptId ?? null,
        receiptJudgement,
        input.receiptJudgementReasons ?? "",
        warningRequired && input.receiptWarningAcknowledged === true ? submittedAt : null,
        warningExplanation,
      );

    const id = Number(result.lastInsertRowid);
    const submitter =
      input.requesterEmail !== undefined && input.requesterEmail !== "" ? input.requesterEmail : input.requesterName;
    const note =
      duplicateWarnings.length > 0
        ? `Possible duplicate of: ${duplicateWarnings.map((warning) => warning.ref).join(", ")}.`
        : "";
    recordEvent(db, id, submitter, "", "submitted", note);
    const submitted = requireRequest(db, id);
    onSubmitted(db, submitted, requiresDirectorApproval(db, submitted.amountPence));
    return { id, ref, duplicateWarnings };
  });
}

// ------------------------------------------------------------ transitions

function recordEvent(db: Db, requestId: number, actor: string, fromStatus: string, toStatus: string, note: string): void {
  db.prepare(
    `INSERT INTO request_events (request_id, at, actor, from_status, to_status, note) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(requestId, nowIso(), actor, fromStatus, toStatus, note);
}

function assertAllowed(request: PaymentRequest, allowed: readonly RequestStatus[], action: string, attempted: string): void {
  if (!allowed.includes(request.status)) {
    throw new Error(
      `Cannot ${action} request ${request.ref}: current status is '${request.status}', which does not allow ` +
        `moving to '${attempted}'. Allowed from: [${allowed.join(", ")}].`,
    );
  }
}

export function startReview(db: Db, id: number, actor: string): PaymentRequest {
  return transact(db, () => {
    const request = requireRequest(db, id);
    assertAllowed(request, ["submitted"], "start review of", "under_review");
    db.prepare(`UPDATE payment_requests SET status = 'under_review' WHERE id = ?`).run(id);
    recordEvent(db, id, actor, request.status, "under_review", "");
    return requireRequest(db, id);
  });
}

/**
 * Production approval path. The first Treasury officer may approve a request
 * below £200. At or above £200 the request stays under review until the other
 * named office (Treasurer/President) records the second, distinct approval.
 */
export function officerApprove(db: Db, id: number, actor: ApprovalActor): PaymentRequest {
  return transact(db, () => {
    const request = requireRequest(db, id);
    assertAllowed(request, ["under_review"], "approve", "approved");
    assertLiveApprovalActor(db, actor);
    assertNotSelfApproval(db, request, actor.label);
    assertPaymentDestinationReady(db, request);
    assertReceiptReady(request);

    const at = nowIso();
    const needsTwo = requiresDirectorApproval(db, request.amountPence);
    if (request.firstApprovalUserId === undefined) {
      if (needsTwo) {
        db.prepare(
          `UPDATE payment_requests
              SET approved_by=?,approved_at=?,first_approval_user_id=?
            WHERE id=?`,
        ).run(actor.label, at, actor.userId, id);
        recordEvent(
          db,
          id,
          actor.label,
          request.status,
          request.status,
          `${actor.role === "treasurer" ? "Treasurer" : "President"} approval recorded; the other national officer is still required.`,
        );
        return requireRequest(db, id);
      }

      db.prepare(
        `UPDATE payment_requests
            SET status='approved',approved_by=?,approved_at=?,first_approval_user_id=?
          WHERE id=?`,
      ).run(actor.label, at, actor.userId, id);
      recordEvent(db, id, actor.label, request.status, "approved", `${actor.role === "treasurer" ? "Treasurer" : "President"} approval recorded.`);
      const approved = requireRequest(db, id);
      onApproved(db, approved);
      return approved;
    }

    if (!needsTwo) throw new Error(`${request.ref} already has the approval it requires.`);
    // The threshold is a setting, so it has to be read here rather than written
    // into the sentence: a Treasurer who raises it in Settings must not be told
    // about the old figure.
    const threshold = formatPence(getPenceSetting(db, "approval.director_threshold_pence"));
    if (request.firstApprovalUserId === actor.userId) {
      throw new Error(`Two distinct signed-in people must approve requests of ${threshold} or more.`);
    }
    const first = db.prepare("SELECT role FROM users WHERE id=?").get(request.firstApprovalUserId) as
      | { role: string }
      | undefined;
    if (first === undefined || !["treasurer", "president"].includes(first.role) || first.role === actor.role) {
      throw new Error(`Requests of ${threshold} or more require one Treasurer approval and one President approval.`);
    }

    db.prepare(
      `UPDATE payment_requests
          SET status='approved',second_approval_user_id=?,director_approved_by=?,director_approved_at=?
        WHERE id=?`,
    ).run(actor.userId, actor.label, at, id);
    recordEvent(db, id, actor.label, request.status, "approved", `${actor.role === "treasurer" ? "Treasurer" : "President"} second approval recorded.`);
    const approved = requireRequest(db, id);
    onApproved(db, approved);
    return approved;
  });
}

export function recordReceiptOverride(
  db: Db,
  id: number,
  actor: ApprovalActor,
  reason: string,
): PaymentRequest {
  return transact(db, () => {
    const request = requireRequest(db, id);
    assertAllowed(request, ["submitted", "under_review"], "override the receipt judgement for", request.status);
    assertLiveApprovalActor(db, actor);
    if (request.receiptJudgement === "looks_valid") throw new Error("This receipt has no warning to override.");
    if (reason.trim().length < 10) throw new Error("Record a specific receipt override reason (at least 10 characters).");
    db.prepare(
      `UPDATE payment_requests
          SET receipt_override_by=?,receipt_override_at=?,receipt_override_reason=?
        WHERE id=?`,
    ).run(actor.label, nowIso(), reason.trim(), id);
    recordEvent(db, id, actor.label, request.status, request.status, `Receipt judgement overridden: ${reason.trim()}`);
    return requireRequest(db, id);
  });
}

/** Legacy compatibility path for reconstructed/tests only; live web routes use officerApprove. */
export function approve(db: Db, id: number, actor: string): PaymentRequest {
  return transact(db, () => {
  const request = requireRequest(db, id);
  assertAllowed(request, ["under_review"], "approve", "approved");
  assertNotSelfApproval(db, request, actor);

  if (requiresDirectorApproval(db, request.amountPence) && request.directorApprovedAt === undefined) {
    throw new Error(
      `Cannot approve request ${request.ref} for ${formatPence(request.amountPence)}: it is at or above the ` +
        `Director co-approval threshold (${formatPence(getPenceSetting(db, "approval.director_threshold_pence"))}) ` +
        `and has not been director-approved yet. Call directorApprove first.`,
    );
  }
  if (requiresDirectorApproval(db, request.amountPence) && sameActor(actor, request.directorApprovedBy)) {
    throw new Error(
      `Cannot approve request ${request.ref}: the Treasurer approval and Director co-approval must be ` +
        `recorded by two distinct signed-in people.`,
    );
  }

  db.prepare(`UPDATE payment_requests SET status = 'approved', approved_by = ?, approved_at = ? WHERE id = ?`).run(
    actor,
    nowIso(),
    id,
  );
  recordEvent(db, id, actor, request.status, "approved", "");
  const approved = requireRequest(db, id);
  onApproved(db, approved);
  return approved;
  });
}

export function directorApprove(db: Db, id: number, actor: string): PaymentRequest {
  return transact(db, () => {
  const request = requireRequest(db, id);
  const allowed: readonly RequestStatus[] = ["submitted", "under_review"];
  if (!allowed.includes(request.status)) {
    throw new Error(
      `Cannot record director approval for request ${request.ref}: current status is '${request.status}'. ` +
        `Director approval can only be recorded while a request is 'submitted' or 'under_review' — i.e. before ` +
        `the Treasurer moves it to 'approved'.`,
    );
  }
  assertNotSelfApproval(db, request, actor);
  if (sameActor(actor, request.approvedBy)) {
    throw new Error(
      `Cannot record Director approval for request ${request.ref}: the Treasurer approval and Director ` +
        `co-approval must be recorded by two distinct signed-in people.`,
    );
  }

  db.prepare(`UPDATE payment_requests SET director_approved_by = ?, director_approved_at = ? WHERE id = ?`).run(
    actor,
    nowIso(),
    id,
  );
  // Recorded as data, not a status change — the request stays exactly where it was.
  recordEvent(db, id, actor, request.status, request.status, "Director approval recorded.");
  return requireRequest(db, id);
  });
}

export function reject(db: Db, id: number, actor: string, reason: string): PaymentRequest {
  return transact(db, () => {
  const request = requireRequest(db, id);
  assertAllowed(request, ["submitted", "under_review", "approved"], "reject", "rejected");
  if (reason.trim() === "") throw new Error("A rejected request must record a reason the requester can see.");

  db.prepare(`UPDATE payment_requests SET status = 'rejected', rejected_reason = ? WHERE id = ?`).run(reason, id);
  recordEvent(db, id, actor, request.status, "rejected", reason);
  const rejected = requireRequest(db, id);
  onRejected(db, rejected);
  return rejected;
  });
}

export function cancel(db: Db, id: number, actor: string): PaymentRequest {
  return transact(db, () => {
  const request = requireRequest(db, id);
  assertAllowed(request, ["submitted", "under_review", "approved"], "cancel", "cancelled");

  db.prepare(`UPDATE payment_requests SET status = 'cancelled' WHERE id = ?`).run(id);
  recordEvent(db, id, actor, request.status, "cancelled", "");
  return requireRequest(db, id);
  });
}

export function markPaid(db: Db, id: number, actor: string, paidOn: string, paidReference: string): PaymentRequest {
  return transact(db, () => {
  const request = requireRequest(db, id);
  assertAllowed(request, ["approved"], "mark paid", "paid");
  assertPaymentDestinationReady(db, request);
  if (paidReference.trim() === "") {
    throw new Error("A paid request must record a bank reference, so it can later be matched to the bank import.");
  }

  db.prepare(`UPDATE payment_requests SET status = 'paid', paid_on = ?, paid_reference = ? WHERE id = ?`).run(
    paidOn,
    paidReference,
    id,
  );
  recordEvent(
    db,
    id,
    actor,
    request.status,
    "paid",
    `Paid ${paidOn}, reference ${paidReference}. No ledger entry yet — posted when the bank row is matched.`,
  );
  const paid = requireRequest(db, id);
  onPaid(db, paid);
  return paid;
  });
}

/**
 * Called once the bank import produces the matching row (see
 * src/bank/import.ts). Posts the single ledger entry for this request — the only
 * place a payment request's money actually enters the ledger — and links
 * `payment_requests.bank_transaction_id`. Column list matches
 * `src/reconstruction/run.ts`'s `insertEntry` exactly.
 */
export function matchToBank(db: Db, id: number, bankTransactionId: number, actor: string = "bank-import"): PaymentRequest {
  return transact(db, () => {
  const request = requireRequest(db, id);
  assertAllowed(request, ["paid"], "bank-match", "bank_matched");

  const bankRow = db.prepare(`SELECT amount_pence AS amountPence FROM bank_transactions WHERE id = ?`).get(
    bankTransactionId,
  ) as unknown as { amountPence: number } | undefined;
  if (bankRow === undefined) throw new Error(`No such bank transaction ${bankTransactionId}.`);
  if (bankRow.amountPence !== -request.amountPence) {
    throw new Error(
      `Cannot match request ${request.ref} (${formatPence(request.amountPence)}) to bank transaction ` +
        `${bankTransactionId} (${formatPence(bankRow.amountPence)}): the amounts do not agree.`,
    );
  }

  const alreadyPosted = db.prepare(`SELECT COUNT(*) AS count FROM ledger_entries WHERE bank_transaction_id = ?`).get(
    bankTransactionId,
  ) as { count: number };
  if (alreadyPosted.count > 0) {
    throw new Error(`Bank transaction ${bankTransactionId} already has a ledger entry posted against it.`);
  }

  const national = chapterIsNational(db, request.chapterId);
  const fund = national ? "unrestricted" : "chapter_restricted";
  // Chapter requests are categorised as chapter activity, as specified. National
  // requests have no equivalent category in the controlled list (payment
  // requests don't carry a category from the requester) — "other" is used and
  // is intentionally the ambiguous case called out in the build report.
  const category = national ? "other" : "chapter_activity";
  const entryDate = request.paidOn ?? nowIso().slice(0, 10);

  db.prepare(
    `INSERT INTO ledger_entries
       (entry_date, kind, chapter_id, fund, designated_to, amount_pence, category, description,
        bank_transaction_id, transfer_group, source, needs_review, review_note, created_at, budget_line_id)
     VALUES (?, 'external', ?, ?, NULL, ?, ?, ?, ?, NULL, 'payment-request', 0, '', ?, ?)`,
  ).run(entryDate, request.chapterId, fund, -request.amountPence, category, `${request.ref}: ${request.purpose}`, bankTransactionId, nowIso(),request.budgetLineId??null);

  db.prepare(`UPDATE payment_requests SET status = 'bank_matched', bank_transaction_id = ? WHERE id = ?`).run(
    bankTransactionId,
    id,
  );
  recordEvent(db, id, actor, request.status, "bank_matched", `Matched to bank transaction ${bankTransactionId}.`);
  return requireRequest(db, id);
  });
}

function chapterIsNational(db: Db, chapterId: string): boolean {
  const row = db.prepare(`SELECT is_national AS isNational FROM chapters WHERE id = ?`).get(chapterId) as
    | { isNational: number }
    | undefined;
  if (row === undefined) throw new Error(`No such chapter ${chapterId}.`);
  return row.isNational === 1;
}

// --------------------------------------------------------------------- SLA

/**
 * Approved-but-unpaid requests older than the SLA setting (7 days by
 * default), so a slow reimbursement is chased within days rather than left
 * to drift for weeks.
 */
export function requestsBreachingSla(db: Db): SlaBreach[] {
  const slaDays = getIntegerSetting(db, "sla.approved_unpaid_days");
  const today = nowIso().slice(0, 10);

  const breaches: SlaBreach[] = [];
  for (const request of listRequests(db, { status: "approved" })) {
    if (request.approvedAt === undefined) continue;
    const days = daysBetween(request.approvedAt.slice(0, 10), today);
    if (days > slaDays) breaches.push({ ...request, daysApproved: days });
  }
  return breaches;
}

/** Lower-cased, trimmed identity for duplicate matching; undefined if blank. */
function normaliseIdentity(value: string | undefined): string | undefined {
  const text = (value ?? "").trim().toLowerCase();
  return text === "" ? undefined : text;
}

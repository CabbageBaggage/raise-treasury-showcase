import type { Route, Ctx } from "../server.ts";
import { esc, money, layout, banner, table, TREASURER_NAV } from "../html.ts";
import { chapterNameFromDb } from "../../domain/chapters.ts";
import { isSpendable } from "../../domain/funds.ts";
import { chapterBalances } from "../../domain/balances.ts";
import {
  getPayee,
  getPaymentDestinationVersion,
  getPaymentDestinationBankDetails,
  type Payee,
} from "../../domain/payees.ts";
import {
  REQUEST_STATUSES,
  STATUS_LABELS,
  isRequestStatus,
  getRequest,
  listRequests,
  listRequestEvents,
  checkDuplicates,
  requestsBreachingSla,
  startReview,
  officerApprove,
  recordReceiptOverride,
  reject,
  cancel,
  markPaid,
  type PaymentRequest,
  type RequestStatus,
  setRequestBudgetLine,
} from "../../domain/requests.ts";

/**
 * The treasurer-facing side of the payment request workflow: a list with
 * status filters, and a detail page that is the whole approval trail an
 * independent examiner will ask for — every event, every duplicate warning,
 * the receipt, and the chapter's live balance, in one place.
 */

// -------------------------------------------------------------- rendering

function statusPill(status: RequestStatus): string {
  const cls: Record<RequestStatus, string> = {
    submitted: "",
    under_review: "warn",
    approved: "warn",
    paid: "ok",
    bank_matched: "ok",
    rejected: "bad",
    cancelled: "bad",
  };
  const suffix = cls[status] === "" ? "" : ` ${cls[status]}`;
  return `<span class="pill${suffix}">${esc(STATUS_LABELS[status])}</span>`;
}

function formatAt(iso: string): string {
  return esc(iso.replace("T", " ").slice(0, 16));
}

function payeeCell(payee: Payee | undefined): string {
  if (payee === undefined) return `<span class="muted">—</span>`;
  const hint = payee.hasBankDetails ? ` <span class="muted">${esc(payee.bankDetailsHint)}</span>` : "";
  return `${esc(payee.name)}${hint}`;
}

function parseId(ctx: Ctx): number | undefined {
  const id = Number(ctx.params["id"]);
  return Number.isInteger(id) && id > 0 ? id : undefined;
}

function requestNav(ctx: Ctx): { readonly nav: typeof TREASURER_NAV; readonly homeHref: string } {
  return { nav: TREASURER_NAV, homeHref: "/" };
}

function notFoundPage(ctx: Ctx): void {
  ctx.html(
    layout({
      title: "Payment request",
      ...requestNav(ctx),
      active: "/requests",
      body: `<p class="empty">No such payment request.</p>`,
    }),
    404,
  );
}

// ------------------------------------------------------------------ list

function listPage(ctx: Ctx): void {
  const statusParam = ctx.query.get("status");
  const status = statusParam !== null && isRequestStatus(statusParam) ? statusParam : undefined;
  const requests = listRequests(ctx.db, status !== undefined ? { status } : {});
  const breaching = new Set(requestsBreachingSla(ctx.db).map((request) => request.id));

  const filters = [
    `<a href="/requests"${status === undefined ? ' class="active"' : ""}>All</a>`,
    ...REQUEST_STATUSES.map(
      (candidate) =>
        `<a href="/requests?status=${esc(candidate)}"${candidate === status ? ' class="active"' : ""}>${esc(
          STATUS_LABELS[candidate],
        )}</a>`,
    ),
  ].join(" · ");

  const rows = requests.map((request) => {
    const payee = request.payeeId !== undefined ? getPayee(ctx.db, request.payeeId) : undefined;
    return [
      `<a href="/requests/${request.id}">${esc(request.ref)}</a>`,
      esc(chapterNameFromDb(ctx.db, request.chapterId)),
      money(request.amountPence),
      payeeCell(payee),
      statusPill(request.status) + (breaching.has(request.id) ? ` <span class="pill bad">SLA</span>` : ""),
      formatAt(request.submittedAt),
    ];
  });

  const slaBanner =
    breaching.size > 0
      ? banner(
          "bad",
          `<p><strong>${breaching.size}</strong> request(s) are approved but unpaid past the SLA. Pay them or find out why they're stuck.</p>`,
        )
      : "";

  ctx.html(
    layout({
      title: "Payment requests",
      ...requestNav(ctx),
      active: "/requests",
      subtitle: "submitted → under review → approved → paid → bank-matched",
      body: `
        ${slaBanner}
        <p class="actions">${filters}</p>
        ${table(["Ref", "Chapter", "Amount", "Payee", "Status", "Submitted"], rows)}
      `,
    }),
  );
}

// ---------------------------------------------------------------- detail

function renderDetailPage(ctx: Ctx, id: number, errorMessage?: string): void {
  const request = getRequest(ctx.db, id);
  if (request === undefined) {
    notFoundPage(ctx);
    return;
  }

  const events = listRequestEvents(ctx.db, id);
  const duplicates = checkDuplicates(ctx.db, {
    payeeId: request.payeeId,
    amountPence: request.amountPence,
    submittedAt: request.submittedAt,
    receiptSha256: request.receiptSha256 !== "" ? request.receiptSha256 : undefined,
    excludeRequestId: id,
  });
  const payee = request.payeeId !== undefined ? getPayee(ctx.db, request.payeeId) : undefined;
  const destination = request.paymentDestinationVersionId === undefined
    ? undefined
    : getPaymentDestinationVersion(ctx.db, request.paymentDestinationVersionId);
  const spendablePence = chapterBalances(ctx.db)
    .filter((balance) => balance.chapterId === request.chapterId && isSpendable(balance.fund))
    .reduce((total, balance) => total + balance.balancePence, 0);
  const overdue = requestsBreachingSla(ctx.db).some((breach) => breach.id === id);

  const cards = `
    <div class="cards">
      <div class="card"><div class="label">Amount</div><div class="value">${money(request.amountPence)}</div></div>
      <div class="card"><div class="label">Status</div><div class="value">${statusPill(request.status)}</div></div>
      <div class="card"><div class="label">${esc(chapterNameFromDb(ctx.db, request.chapterId))} spendable balance</div><div class="value">${money(spendablePence)}</div></div>
    </div>
  `;

  const errorBanner = errorMessage !== undefined ? banner("bad", `<p>${esc(errorMessage)}</p>`) : "";
  const overdueBanner = overdue
    ? banner("bad", `<p>Approved but still unpaid, past the SLA. Pay it or record why it is waiting, so the claimant is not left chasing.</p>`)
    : "";
  const duplicateBanner =
    duplicates.length > 0
      ? banner(
          "warn",
          `<p><strong>Possible duplicate.</strong></p><ul>${duplicates
            .map((warning) => `<li><a href="/requests/${warning.requestId}">${esc(warning.ref)}</a>: ${esc(warning.reason)}</li>`)
            .join("")}</ul>`,
        )
      : "";

  const receiptLinks: string[] = [];
  if (request.receiptId !== undefined) {
    receiptLinks.push(`<a href="/receipts/${request.receiptId}/file">Uploaded receipt</a>`);
  }
  if (request.receiptUrl !== "") {
    receiptLinks.push(`<a href="${esc(request.receiptUrl)}">Supporting receipt link</a>`);
  }
  const receiptLine =
    receiptLinks.length > 0 ? `<p><strong>Receipt:</strong> ${receiptLinks.join(" · ")}</p>` : `<p class="muted">No receipt on file.</p>`;

  const eventRows = events.map((event) => [
    formatAt(event.at),
    esc(event.actor),
    event.fromStatus === "" ? `→ ${esc(event.toStatus)}` : `${esc(event.fromStatus)} → ${esc(event.toStatus)}`,
    esc(event.note),
  ]);

  const details = `
    <h2>Details</h2>
    <p><strong>Chapter:</strong> ${esc(chapterNameFromDb(ctx.db, request.chapterId))}</p>
    <p><strong>Requester:</strong> ${esc(request.requesterName)}${
      request.requesterEmail !== "" ? ` (${esc(request.requesterEmail)})` : ""
    }</p>
    <p><strong>Payee:</strong> ${payeeCell(payee)}</p>
    <p><strong>Frozen payment destination:</strong> ${destination === undefined
      ? `<span class="${request.paymentDestinationRequired ? "pill bad" : "muted"}">${request.paymentDestinationRequired ? "Missing" : "Not required for this legacy record"}</span>`
      : `${esc(destination.accountName)} <span class="muted">${esc(destination.bankDetailsHint)}</span>`}</p>
    <p><strong>Purpose:</strong> ${esc(request.purpose)}</p>
    ${receiptLine}
    <p><strong>Receipt judgement:</strong> ${request.receiptJudgement === "looks_valid"
      ? `<span class="pill ok">Looks valid</span>`
      : request.receiptJudgement === "manual_review"
        ? `<span class="pill warn">Manual review</span>`
        : `<span class="pill bad">Likely not a receipt</span>`}${request.receiptJudgementReasons === "" ? "" : ` — ${esc(request.receiptJudgementReasons)}`}</p>
    ${request.receiptWarningAcknowledgedAt === undefined ? "" : `<p><strong>Claimant warning response:</strong> acknowledged${request.receiptWarningExplanation === "" ? "" : ` — ${esc(request.receiptWarningExplanation)}`}</p>`}
    ${request.receiptOverrideAt === undefined ? "" : `<p><strong>Receipt override:</strong> ${esc(request.receiptOverrideBy)} — ${esc(request.receiptOverrideReason)}</p>`}
    ${request.status === "rejected" ? `<p><strong>Rejected because:</strong> ${esc(request.rejectedReason)}</p>` : ""}
    ${
      request.approvedAt !== undefined
        ? `<p><strong>First national-officer approval:</strong> ${esc(request.approvedBy)} on ${formatAt(request.approvedAt)}</p>`
        : ""
    }
    ${
      request.secondApprovalUserId !== undefined
        ? `<p><strong>Second national-officer approval:</strong> ${esc(request.directorApprovedBy)} on ${formatAt(request.directorApprovedAt!)}</p>`
        : ""
    }
    ${
      request.paidOn !== undefined
        ? `<p><strong>Paid:</strong> ${esc(request.paidOn)}, reference ${esc(request.paidReference)}</p>`
        : ""
    }
  `;

  ctx.html(
    layout({
      title: request.ref,
      ...requestNav(ctx),
      active: "/requests",
      subtitle: `${STATUS_LABELS[request.status]} · submitted ${formatAt(request.submittedAt)}`,
      body: `
        ${errorBanner}${overdueBanner}${duplicateBanner}
        ${cards}
        ${details}
        ${actionForms(ctx, request)}
        <h2>Event trail</h2>
        ${table(["When", "Who", "Transition", "Note"], eventRows)}
        <p><a href="/requests">&larr; All requests</a></p>
      `,
    }),
  );
}

function actionForms(ctx:Ctx,request: PaymentRequest): string {
  const role=ctx.role;
  const forms: string[] = [];
  const canOperate = role === "treasurer" || role === "director";
  const canApprove = role === "treasurer" || role === "president";
  const canDecide = canApprove;

  if (role === "treasurer" && request.paymentDestinationVersionId !== undefined) {
    forms.push(`
      <form method="post" action="/requests/${request.id}/payment-destination/reveal">
        <label>Reason for revealing bank details</label>
        <input name="reason" required minlength="10" placeholder="e.g. Enter approved bank transfer">
        <button type="submit" class="secondary">Reveal once</button>
      </form>
    `);
  }

  if ((canOperate || canApprove) && request.status === "submitted") {
    forms.push(`
      <form method="post" action="/requests/${request.id}/review">
        <button type="submit">Start review</button>
      </form>
    `);
  }

  if (request.status === "under_review") {
    if (canApprove && request.receiptJudgement !== "looks_valid" && request.receiptOverrideAt === undefined) {
      forms.push(`
        <form method="post" action="/requests/${request.id}/receipt-override">
          <label>Reason for accepting this document for payment review</label>
          <textarea name="reason" required minlength="10"></textarea>
          <button type="submit" class="secondary">Record receipt override</button>
        </form>
      `);
    }
    if (canApprove) {
      const pots=ctx.db.prepare(`SELECT bl.id,COALESCE(NULLIF(bl.description,''),bl.category) AS label FROM budget_lines bl JOIN budgets b ON b.id=bl.budget_id WHERE bl.chapter_id=? AND bl.kind='cost' ORDER BY b.financial_year DESC,bl.id`).all(request.chapterId) as unknown as {id:number;label:string}[];
      forms.push(`
        <form method="post" action="/requests/${request.id}/approve">
          ${pots.length===0?`<p class="muted">No spending pot is available; this will stay in the unassigned expenditure queue.</p>`:`<label>Budget pot</label><select name="budgetLineId" required><option value="">Choose a pot</option>${pots.map(p=>`<option value="${p.id}"${request.budgetLineId===p.id?" selected":""}>${esc(p.label)}</option>`).join("")}</select>`}
          <button type="submit">${request.firstApprovalUserId === undefined ? "Record approval" : "Record second approval"}</button>
        </form>
      `);
    }
  }

  if (canOperate && request.status === "approved") {
    const today = new Date().toISOString().slice(0, 10);
    forms.push(`
      <form method="post" action="/requests/${request.id}/mark-paid">
        <label>Paid on</label><input type="date" name="paidOn" value="${today}" required>
        <label>Bank reference</label><input name="paidReference" required placeholder="e.g. FP-2026-0812">
        <button type="submit">Mark paid</button>
      </form>
    `);
  }

  if (canDecide && ["submitted", "under_review", "approved"].includes(request.status)) {
    forms.push(`
      <form method="post" action="/requests/${request.id}/reject">
        <label>Reason (the requester will see this)</label><textarea name="reason" required></textarea>
        <button type="submit" class="secondary">Reject</button>
      </form>
    `);
    forms.push(`
      <form method="post" action="/requests/${request.id}/cancel">
        <button type="submit" class="secondary">Cancel</button>
      </form>
    `);
  }

  if (forms.length === 0) {
    return "";
  }
  return `<h2>Actions</h2><div class="cards">${forms.map((form) => `<div class="card">${form}</div>`).join("")}</div>`;
}

// ------------------------------------------------------------------ actions

async function runAction(ctx: Ctx, action: (id: number, form: Record<string, string>, actor: string) => void): Promise<void> {
  const id = parseId(ctx);
  if (id === undefined) {
    notFoundPage(ctx);
    return;
  }
  const form = await ctx.form();
  const actor = ctx.actor;

  try {
    if (actor === undefined || actor === "") throw new Error("Your signed-in identity is missing. Sign in again.");
    action(id, form, actor);
    ctx.redirect(`/requests/${id}`);
  } catch (error) {
    renderDetailPage(ctx, id, error instanceof Error ? error.message : String(error));
  }
}

function approvalActor(ctx: Ctx) {
  const identity = ctx.identity;
  if (
    identity === undefined || identity.userId === undefined ||
    (identity.role !== "treasurer" && identity.role !== "president")
  ) {
    throw new Error("A current Treasurer or President Google sign-in is required.");
  }
  return {
    userId: identity.userId,
    role: identity.role,
    label: ctx.actor ?? identity.email,
    authMethod: identity.authMethod,
  } as const;
}

async function runOfficerAction(
  ctx: Ctx,
  action: (id: number, form: Record<string, string>, actor: ReturnType<typeof approvalActor>) => void,
): Promise<void> {
  const id = parseId(ctx);
  if (id === undefined) return notFoundPage(ctx);
  const form = await ctx.form();
  try {
    action(id, form, approvalActor(ctx));
    ctx.redirect(`/requests/${id}`);
  } catch (error) {
    renderDetailPage(ctx, id, error instanceof Error ? error.message : String(error));
  }
}

async function revealPaymentDestination(ctx: Ctx): Promise<void> {
  const id = parseId(ctx);
  if (id === undefined) return notFoundPage(ctx);
  const form = await ctx.form();
  try {
    const request = getRequest(ctx.db, id);
    const identity = ctx.identity;
    if (request === undefined) throw new Error("No such payment request.");
    if (
      identity?.role !== "treasurer" || identity.userId === undefined || identity.authMethod !== "google" ||
      identity.authenticatedAt === undefined || Date.now() - identity.authenticatedAt > 15 * 60_000
    ) {
      throw new Error("Sign in again with the Treasury Treasurer Google account before revealing payment details.");
    }
    if (request.paymentDestinationVersionId === undefined) throw new Error("This request has no frozen payment destination.");
    const reason = (form["reason"] ?? "").trim();
    if (reason.length < 10) throw new Error("Record a specific reveal reason (at least 10 characters).");
    const details = getPaymentDestinationBankDetails(ctx.db, request.paymentDestinationVersionId);
    ctx.db.prepare(
      `INSERT INTO bank_detail_reveal_events
         (request_id,destination_version_id,actor_user_id,actor,reason,revealed_at)
       VALUES (?,?,?,?,?,?)`,
    ).run(id, request.paymentDestinationVersionId, identity.userId, ctx.actor ?? identity.email, reason, new Date().toISOString());
    ctx.html(layout({
      title: `Payment destination for ${request.ref}`,
      ...requestNav(ctx),
      active: "/requests",
      body: `${banner("warn", `<p>Confidential payment details. Use them only for this payment; do not copy them into notes, email, or chat.</p>`)}
        <p><strong>Account name:</strong> ${esc(details.accountName)}</p>
        <p><strong>Sort code:</strong> ${esc(details.sortCode)}</p>
        <p><strong>Account number:</strong> ${esc(details.accountNumber)}</p>
        <p><a href="/requests/${id}">Return to ${esc(request.ref)}</a></p>`,
    }));
  } catch (error) {
    renderDetailPage(ctx, id, error instanceof Error ? error.message : String(error));
  }
}

// ---------------------------------------------------------------- routes

export const requestsRoutes: readonly Route[] = [
  { method: "GET", path: "/requests", access: "authenticated", handle: (ctx) => listPage(ctx) },
  {
    method: "GET",
    path: "/requests/:id",
    access: "authenticated",
    handle: (ctx) => {
      const id = parseId(ctx);
      if (id === undefined) {
        notFoundPage(ctx);
        return;
      }
      renderDetailPage(ctx, id);
    },
  },
  {
    method: "POST",
    path: "/requests/:id/review",
    access: "authenticated",
    handle: (ctx) => runAction(ctx, (id, _form, actor) => startReview(ctx.db, id, actor)),
  },
  {
    method: "POST",
    path: "/requests/:id/approve",
    access: "authenticated",
    handle: (ctx) => runOfficerAction(ctx, (id, form, actor) => {const line=(form["budgetLineId"]??"").trim();if(line!=="")setRequestBudgetLine(ctx.db,id,Number(line));officerApprove(ctx.db,id,actor);}),
  },
  {
    method: "POST",
    path: "/requests/:id/receipt-override",
    access: "authenticated",
    handle: (ctx) => runOfficerAction(ctx, (id, form, actor) => recordReceiptOverride(ctx.db, id, actor, form["reason"] ?? "")),
  },
  {
    method: "POST",
    path: "/requests/:id/payment-destination/reveal",
    access: "treasurer",
    handle: revealPaymentDestination,
  },
  {
    method: "POST",
    path: "/requests/:id/reject",
    access: "authenticated",
    handle: (ctx) => runOfficerAction(ctx, (id, form, actor) => reject(ctx.db, id, actor.label, form["reason"] ?? "")),
  },
  {
    method: "POST",
    path: "/requests/:id/cancel",
    access: "authenticated",
    handle: (ctx) => runOfficerAction(ctx, (id, _form, actor) => cancel(ctx.db, id, actor.label)),
  },
  {
    method: "POST",
    path: "/requests/:id/mark-paid",
    access: "treasurer",
    handle: (ctx) =>
      runAction(ctx, (id, form, actor) => markPaid(ctx.db, id, actor, form["paidOn"] ?? "", form["paidReference"] ?? "")),
  },
];

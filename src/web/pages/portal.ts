import { randomBytes } from "node:crypto";
import type { Route, Ctx } from "../server.ts";
import { esc, money, layout, banner, table, chapterNav, brandForChapter } from "../html.ts";
import type { Db } from "../../db/index.ts";
import { nowIso, transact } from "../../db/index.ts";
import { isSpendable, FUND_LABELS } from "../../domain/funds.ts";
import { chapterBalances } from "../../domain/balances.ts";
import { formatUkDate } from "../../core/dates.ts";
import {
  listPayees,
  upsertPayee,
  hasPayeeKey,
  paymentProfileForUser,
  upsertPaymentProfile,
  createPaymentDestinationVersion,
} from "../../domain/payees.ts";
import { parsePounds } from "../../core/money.ts";
import { submitRequest, listRequests, STATUS_LABELS, type PaymentRequest } from "../../domain/requests.ts";
import { trainingGate } from "../../domain/training.ts";
import { ALLOWED_RECEIPT_MEDIA_TYPES, MAX_FILE_BYTES, parseMultipart } from "../../receipts/multipart.ts";
import { extractReceipt, parseExtractionJson } from "../../receipts/extract.ts";
import { getReceipt, readReceiptBytes, storeReceipt } from "../../receipts/store.ts";
import { activeMembershipForUser, membershipForUser, membershipState, type ChapterMembership } from "../../domain/chapter-memberships.ts";
import { CASE_STATUS_LABELS, listChapterCaseEvents, listChapterCases, submitChapterCase, type ChapterCase } from "../../domain/chapter-cases.ts";
import { attachBrowserDerivative } from "../../receipts/normalise.ts";
import type { ReceiptJudgement } from "../../domain/requests.ts";

/**
 * The chapter portal: a tokenised, read-only link with no login. The token
 * itself is the credential, so every route here resolves it first and — on
 * anything wrong with it — renders a plain "this link is no longer valid"
 * page rather than letting a bad token fall through to a 404 or a crash.
 *
 * This page exists to answer one question without a message to the
 * treasurer: "is my money coming?" — so status and dates are front and
 * centre on both the balance view and the request list.
 */

export type PortalTokenResolution =
  | { readonly ok: true; readonly chapterId: string; readonly chapterName: string }
  | { readonly ok: false; readonly reason: string };

export function resolvePortalToken(db: Db, token: string): PortalTokenResolution {
  if (token.trim() === "") return { ok: false, reason: "This link is not recognised." };

  const row = db
    .prepare(
      `SELECT ct.chapter_id AS chapterId, ct.expires_at AS expiresAt, ct.revoked AS revoked, c.name AS chapterName
       FROM chapter_tokens ct JOIN chapters c ON c.id = ct.chapter_id
       WHERE ct.token = ?`,
    )
    .get(token) as unknown as { chapterId: string; expiresAt: string; revoked: number; chapterName: string } | undefined;

  if (row === undefined) return { ok: false, reason: "This link is not recognised." };
  if (row.revoked === 1) return { ok: false, reason: "This link has been revoked." };
  if (row.expiresAt < nowIso().slice(0, 10)) return { ok: false, reason: "This link has expired." };
  return { ok: true, chapterId: row.chapterId, chapterName: row.chapterName };
}

function invalidPage(ctx: Ctx, reason: string): void {
  ctx.html(
    layout({
      title: "Chapter portal",
      body: `${banner("bad", `<p>${esc(reason)}</p>`)}<p class="muted">Ask the Treasurer for a fresh link.</p>`,
    }),
    410,
  );
}

// ------------------------------------------------------------------ shared

type ChapterTransaction = {
  readonly entryDate: string;
  readonly fund: string;
  readonly category: string;
  readonly description: string;
  readonly amountPence: number;
  readonly runningBalancePence: number;
};

function chapterTransactions(db: Db, chapterId: string, limit: number): ChapterTransaction[] {
  return db
    .prepare(
      `SELECT entryDate, fund, category, description, amountPence, runningBalancePence
         FROM (
           SELECT id, entry_date AS entryDate, fund, category, description,
                  amount_pence AS amountPence,
                  CAST(SUM(CASE WHEN fund IN ('amf_pass_through','designated') THEN 0 ELSE amount_pence END)
                    OVER (ORDER BY entry_date, id) AS INTEGER) AS runningBalancePence
             FROM ledger_entries WHERE chapter_id = ?
         )
        ORDER BY entryDate DESC, id DESC LIMIT ?`,
    )
    .all(chapterId, limit) as unknown as ChapterTransaction[];
}

function spendableBalanceCards(db: Db, chapterId: string): string {
  const balances = chapterBalances(db).filter((balance) => balance.chapterId === chapterId && isSpendable(balance.fund));
  const total = balances.reduce((sum, balance) => sum + balance.balancePence, 0);
  const byFund = balances
    .map(
      (balance) =>
        `<div class="card"><div class="label">${esc(FUND_LABELS[balance.fund])}</div><div class="value">${money(balance.balancePence)}</div></div>`,
    )
    .join("");
  return `
    <div class="cards">
      <div class="card"><div class="label">Total spendable</div><div class="value">${money(total)}</div></div>
      ${byFund}
    </div>
  `;
}

function requestRows(requests: readonly PaymentRequest[]): (readonly string[])[] {
  return requests.map((request) => [
    esc(request.ref),
    money(request.amountPence),
    esc(request.purpose),
    `<span class="pill${request.status === "rejected" || request.status === "cancelled" ? " bad" : ""}">${esc(
      STATUS_LABELS[request.status],
    )}</span>`,
    esc(formatUkDate(request.submittedAt)),
  ]);
}

// --------------------------------------------------------------- balance

function balancePage(ctx: Ctx, token: string): void {
  const resolution = resolvePortalToken(ctx.db, token);
  if (!resolution.ok) {
    invalidPage(ctx, resolution.reason);
    return;
  }
  const { chapterId, chapterName } = resolution;

  const balanceCards = spendableBalanceCards(ctx.db, chapterId);
  const transactions = chapterTransactions(ctx.db, chapterId, 20);
  const requests = listRequests(ctx.db, { chapterId });

  const transactionRows = transactions.map((row) => [
    esc(formatUkDate(row.entryDate)),
    esc(FUND_LABELS[row.fund as keyof typeof FUND_LABELS] ?? row.fund),
    esc(row.description),
    money(row.amountPence),
  ]);

  ctx.html(
    layout({
      title: chapterName,
      subtitle: "Your private chapter finance portal",
      brand: brandForChapter(chapterId),
      body: `
        ${balanceCards}
        <p class="actions"><a href="/portal/${esc(token)}/request">Request money &rarr;</a></p>
        <h2>Requests</h2>
        ${table(["Ref", "Amount", "Purpose", "Status", "Submitted"], requestRows(requests))}
        <h2>Recent transactions</h2>
        ${table(["Date", "Fund", "Description", "Amount"], transactionRows)}
      `,
    }),
  );
}

// -------------------------------------------------------------- new request

function requestFormPage(ctx: Ctx, token: string, errorMessage?: string, values?: Record<string, string>): void {
  const resolution = resolvePortalToken(ctx.db, token);
  if (!resolution.ok) {
    invalidPage(ctx, resolution.reason);
    return;
  }
  const { chapterId, chapterName } = resolution;

  const balanceCards = spendableBalanceCards(ctx.db, chapterId);
  const payees = listPayees(ctx.db, { chapterId });
  const payeeOptions = payees
    .map((payee) => `<option value="${payee.id}">${esc(payee.name)} (${esc(payee.bankDetailsHint || "no bank details")})</option>`)
    .join("");

  const v = values ?? {};
  const errorBanner = errorMessage !== undefined ? banner("bad", `<p>${esc(errorMessage)}</p>`) : "";
  const keyNote = hasPayeeKey()
    ? ""
    : `<p class="muted">Bank details cannot be stored right now (no encryption key configured) — leave the new-payee bank fields blank and let the Treasurer add them separately.</p>`;

  ctx.html(
    layout({
      title: `Request money — ${chapterName}`,
      subtitle: "Your chapter's live spendable balance is shown below.",
      brand: brandForChapter(chapterId),
      body: `
        ${errorBanner}
        ${balanceCards}
        <form method="post" action="/portal/${esc(token)}/request" enctype="multipart/form-data">
          <label>Your name</label>
          <input name="requesterName" required value="${esc(v["requesterName"] ?? "")}">

          <label>Your email</label>
          <input type="email" name="requesterEmail" value="${esc(v["requesterEmail"] ?? "")}">

          <label>Amount (£)</label>
          <input name="amountPounds" required inputmode="decimal" placeholder="e.g. 42.50" value="${esc(v["amountPounds"] ?? "")}">

          <label>What is the money for?</label>
          <textarea name="purpose" required>${esc(v["purpose"] ?? "")}</textarea>

          <label>Receipt file</label>
          <input type="file" name="receiptFile" required accept="${esc([...ALLOWED_RECEIPT_MEDIA_TYPES].join(","))}">
          <p class="muted">
            Required. JPEG, PNG, WEBP, HEIC or PDF, up to ${Math.floor(MAX_FILE_BYTES / (1024 * 1024))} MB.
            Raise stores the file securely and sends it to OpenAI only to extract the merchant, date, amount,
            currency and visible evidence. The extraction never approves payment; a Treasurer or President reviews it.
          </p>

          <label>Supporting receipt link (optional)</label>
          <input name="receiptUrl" value="${esc(v["receiptUrl"] ?? "")}">

          <h2>Who gets paid</h2>
          <label>Existing payee</label>
          <select name="payeeId">
            <option value="">— choose an existing payee, or add a new one below —</option>
            ${payeeOptions}
          </select>

          <label>Or add a new payee: name</label>
          <input name="newPayeeName" value="${esc(v["newPayeeName"] ?? "")}">
          <label>Sort code</label>
          <input name="newPayeeSortCode" value="${esc(v["newPayeeSortCode"] ?? "")}">
          <label>Account number</label>
          <input name="newPayeeAccountNumber" value="${esc(v["newPayeeAccountNumber"] ?? "")}">
          ${keyNote}

          <p class="actions"><button type="submit">Submit request</button></p>
        </form>
      `,
    }),
  );
}

async function submitFromPortal(ctx: Ctx, token: string): Promise<void> {
  const resolution = resolvePortalToken(ctx.db, token);
  if (!resolution.ok) {
    invalidPage(ctx, resolution.reason);
    return;
  }
  const { chapterId } = resolution;
  let form: Record<string, string> = {};
  let receiptFile: Awaited<ReturnType<typeof parseMultipart>>["files"][number] | undefined;
  let receiptDerivative: Awaited<ReturnType<typeof parseMultipart>>["files"][number] | undefined;

  try {
    const parsed = await parseMultipart(ctx.req);
    form = parsed.fields;
    ctx.validateCsrf(form);
    const receiptFiles = parsed.files.filter((file) => file.fieldName === "receiptFile");
    if (receiptFiles.length !== 1 || parsed.files.some((file)=>file.fieldName!=="receiptFile"&&file.fieldName!=="receiptDerivative")) {
      throw new Error("Upload exactly one receipt file.");
    }
    receiptFile = receiptFiles[0];
    receiptDerivative = parsed.files.find((file)=>file.fieldName==="receiptDerivative");
  } catch (error) {
    requestFormPage(ctx, token, error instanceof Error ? error.message : String(error), form);
    return;
  }

  try {
    const requesterName = (form["requesterName"] ?? "").trim();
    const requesterEmail = (form["requesterEmail"] ?? "").trim();
    const purpose = (form["purpose"] ?? "").trim();
    const amountPounds = (form["amountPounds"] ?? "").trim();
    if (requesterName === "") throw new Error("Your name is required.");
    if (purpose === "") throw new Error("Tell us what the money is for.");
    const amountPence = parsePounds(amountPounds);
    if (amountPence <= 0) throw new Error("The amount must be greater than zero.");

    // Expense training gate. Checked before a payee is created, so someone
    // without current training never leaves a half-made record behind — and
    // before the claim exists at all, because the point is that untrained
    // people do not submit claims, not that we reject them afterwards.
    const gate = trainingGate(ctx.db, requesterEmail, chapterId);
    if (!gate.allowed) {
      throw new Error(
        `${gate.reason ?? "Expense training is required before you can claim."} ` +
          `It takes about 10 minutes: ${gate.trainingUrl}`,
      );
    }

    let payeeId: number | undefined;
    const selectedPayeeId = (form["payeeId"] ?? "").trim();
    const newPayeeName = (form["newPayeeName"] ?? "").trim();
    if (selectedPayeeId !== "" && newPayeeName !== "") {
      throw new Error("Choose an existing payee or add a new one, not both.");
    }
    if (selectedPayeeId !== "") {
      const candidate = Number(selectedPayeeId);
      if (!Number.isInteger(candidate) || !listPayees(ctx.db, { chapterId }).some((payee) => payee.id === candidate)) {
        throw new Error("The selected payee does not belong to this chapter.");
      }
      payeeId = candidate;
    }

    const receiptUrl = (form["receiptUrl"] ?? "").trim();
    if (receiptUrl !== "") {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(receiptUrl);
      } catch {
        throw new Error("A supporting receipt link must be a complete HTTPS address.");
      }
      if (parsedUrl.protocol !== "https:") throw new Error("A supporting receipt link must use HTTPS.");
    }

    const submission = transact(ctx.db, () => {
      if (newPayeeName !== "") {
        const sortCode = (form["newPayeeSortCode"] ?? "").trim();
        const accountNumber = (form["newPayeeAccountNumber"] ?? "").trim();
        if ((sortCode === "") !== (accountNumber === "")) {
          throw new Error("Enter both the sort code and account number, or leave both blank.");
        }
        payeeId = upsertPayee(ctx.db, {
          name: newPayeeName,
          chapterId,
          ...(sortCode !== "" ? { bankDetails: { accountName: newPayeeName, sortCode, accountNumber } } : {}),
        });
      }

      const stored = storeReceipt(ctx.db, {
        bytes: receiptFile!.bytes,
        filename: receiptFile!.filename,
        mediaType: receiptFile!.mediaType,
        uploadedBy: requesterEmail === "" ? requesterName : `${requesterName} <${requesterEmail}>`,
      });
      if(receiptDerivative!==undefined) attachBrowserDerivative(ctx.db,stored.id,receiptDerivative.bytes);
      const result = submitRequest(ctx.db, {
        chapterId,
        requesterName,
        requesterEmail,
        ...(payeeId !== undefined ? { payeeId } : {}),
        amountPence,
        purpose,
        receiptUrl,
        receiptId: stored.id,
        receiptSha256: stored.sha256,
      });
      // A content-deduplicated receipt may already belong to another request;
      // preserve its first link while every request still carries receipt_id.
      ctx.db.prepare(`UPDATE receipts SET request_id = COALESCE(request_id, ?) WHERE id = ?`).run(result.id, stored.id);
      return { result, stored };
    });

    // Best effort and fail-closed: transport/model errors are recorded on the
    // receipt, never allowed to unwind an already-valid reimbursement claim.
    await extractReceipt(ctx.db, submission.stored.id, submission.result.id);

    const warningsHtml =
      submission.result.duplicateWarnings.length > 0
        ? banner(
            "warn",
            `<p><strong>Heads up — this looks similar to a previous request:</strong></p><ul>${submission.result.duplicateWarnings
              .map((warning) => `<li>${esc(warning.reason)}</li>`)
              .join("")}</ul><p>It has still been submitted — the Treasurer will take a look.</p>`,
          )
        : "";

    ctx.html(
      layout({
        title: "Request submitted",
        brand: brandForChapter(chapterId),
        body: `
          ${banner("ok", `<p>Submitted as <strong>${esc(submission.result.ref)}</strong>. The receipt was uploaded and checked; you'll be able to see the request status on your portal page.</p>`)}
          ${warningsHtml}
          <p class="actions"><a href="/portal/${esc(token)}">&larr; Back to portal</a></p>
        `,
      }),
    );
  } catch (error) {
    requestFormPage(ctx, token, error instanceof Error ? error.message : String(error), form);
  }
}

// ------------------------------------------------ authenticated chapter UX

function memberContext(ctx: Ctx): ChapterMembership | undefined {
  const chapterId = ctx.params["chapterId"] ?? "";
  const userId = ctx.identity?.userId;
  if (ctx.identity?.role !== "chapter_leader" || userId === undefined) return undefined;
  const membership = membershipForUser(ctx.db, userId, chapterId);
  if (membership === undefined) {
    ctx.html(layout({ title: "Not found", body: `<p class="empty">No such page.</p>` }), 404);
    return undefined;
  }
  const chapter = ctx.db.prepare("SELECT status FROM chapters WHERE id=?").get(chapterId) as { status: string } | undefined;
  if (chapter?.status === "closed") {
    ctx.html(layout({ title: "Chapter closed", body: banner("bad", `<p>This chapter is closed and cannot accept submissions or expose its former portal.</p>`) }), 404);
    return undefined;
  }
  const state = membershipState(membership);
  if (state === "revoked") {
    ctx.html(layout({ title: "Access unavailable", body: banner("bad", `<p>Your access to this chapter has been revoked. Contact the Treasurer if this looks wrong.</p>`), chapterMode: true, brand: brandForChapter(chapterId) }), 404);
    return undefined;
  }
  if (state === "expired" || state === "invited") {
    ctx.html(layout({ title: state === "expired" ? "Chapter access ended" : "Complete your training", body: state === "expired" ? `${banner("warn", `<p>Your chapter access ended at the annual 1 August reset. Ask the national team for a new invitation if you are an approved leader this year.</p>`)}` : `${banner("warn", `<p>Complete expense training to activate this approved membership.</p>`)}<p><a class="button" href="/training?chapter=${encodeURIComponent(chapterId)}">Start training</a></p>`, chapterName: membership.chapterName, chapterMode: true, brand: brandForChapter(chapterId) }), 403);
    return undefined;
  }
  return membership;
}

function memberLayout(membership: ChapterMembership, active: string, title: string, body: string, subtitle?: string): string {
  return layout({ title, body, ...(subtitle!==undefined?{subtitle}:{}), nav: chapterNav(membership.chapterId), active, homeHref: `/chapter/${encodeURIComponent(membership.chapterId)}`, chapterName: membership.chapterName, chapterMode: true, brand: brandForChapter(membership.chapterId) });
}

function totalSpendable(db: Db, chapterId: string): number {
  return chapterBalances(db).filter((balance) => balance.chapterId === chapterId && isSpendable(balance.fund)).reduce((sum,balance)=>sum+balance.balancePence,0);
}

function plainRequestStatus(request: PaymentRequest): string {
  return STATUS_LABELS[request.status].replace("Submitted", "Waiting for review");
}

function authenticatedOverview(ctx: Ctx): void {
  const membership = memberContext(ctx); if (membership === undefined) return;
  const requests = listRequests(ctx.db,{chapterId:membership.chapterId}).filter((request)=>!["bank_matched","rejected","cancelled"].includes(request.status)).slice(0,5);
  const cases = listChapterCases(ctx.db,{chapterId:membership.chapterId}).filter((item)=>!["payment_received","cancelled","closed"].includes(item.status)).slice(0,5);
  const transactions=chapterTransactions(ctx.db,membership.chapterId,5);
  const renewal = membership.expiresAt !== undefined && membershipState(membership)==="training_due" ? banner("warn",`<p>Your chapter access will be revoked on 1 August. If you will remain a leader next year, the national team will need to invite you again.</p>`) : "";
  const openRows=[...requests.map(request=>({date:request.submittedAt,description:request.purpose,amount:request.amountPence,status:plainRequestStatus(request)})),...cases.map(item=>({date:item.updatedAt,description:item.kind==="incoming_payment"?`Incoming payment from ${item.payerName}`:item.subject,amount:item.expectedAmountPence,status:CASE_STATUS_LABELS[item.status]}))].sort((a,b)=>b.date.localeCompare(a.date)).slice(0,5);
  ctx.html(memberLayout(membership,`/chapter/${membership.chapterId}`,membership.chapterName,`
    ${renewal}
    <div class="card hero-value"><div class="label">Money available</div><div class="value">${money(totalSpendable(ctx.db,membership.chapterId))}</div><div class="note">Available for this chapter</div></div>
    <h2>What would you like to do?</h2>
    <div class="cards">
      <a class="card action-card" href="/chapter/${encodeURIComponent(membership.chapterId)}/submit/expense"><span><strong>Claim an expense</strong><br>Upload a receipt and request reimbursement.</span><span class="arrow">→</span></a>
      <a class="card action-card" href="/chapter/${encodeURIComponent(membership.chapterId)}/submit/incoming"><span><strong>Tell us about money coming in</strong><br>Let us know about sponsorship or another expected payment.</span><span class="arrow">→</span></a>
      <a class="card action-card" href="/chapter/${encodeURIComponent(membership.chapterId)}/submit/question"><span><strong>Ask the national team</strong><br>Anything else about your chapter’s finances.</span><span class="arrow">→</span></a>
    </div>
    <p class="muted">Unsure which option to use? <a href="/help?chapter=${encodeURIComponent(membership.chapterId)}">Open help &amp; useful links</a>.</p>
    <div class="section-head"><h2>Open submissions</h2><a href="/chapter/${encodeURIComponent(membership.chapterId)}/activity">All activity</a></div>
    ${table(["Last update","Description","Amount","Status"],openRows.map(item=>[esc(formatUkDate(item.date)),esc(item.description),item.amount===undefined?"":money(item.amount),`<span class="pill">${esc(item.status)}</span>`]))}
    <h2>Recent activity</h2>
    ${table(["Date","Description","Amount","Available after"],transactions.map(item=>[esc(formatUkDate(item.entryDate)),esc(item.description),money(item.amountPence),`<strong>${money(item.runningBalancePence)}</strong>`]))}
  `));
}

function submitHub(ctx: Ctx): void {
  const m=memberContext(ctx); if(m===undefined)return; const root=`/chapter/${encodeURIComponent(m.chapterId)}/submit`;
  ctx.html(memberLayout(m,root,"Submit",`<p>Choose the option that best describes what you need. On each form, all fields are required unless marked optional.</p><div class="cards">
    <a class="card action-card" href="${root}/expense"><span><strong>Claim an expense</strong><br>Request reimbursement for something already paid.</span><span class="arrow">→</span></a>
    <a class="card action-card" href="${root}/incoming"><span><strong>Tell us about money coming in</strong><br>Help us recognise an expected sponsorship or payment.</span><span class="arrow">→</span></a>
    <a class="card action-card" href="${root}/question"><span><strong>Ask the national team</strong><br>Send another chapter finance question.</span><span class="arrow">→</span></a>
  </div>`));
}

function memberPaymentDetailsPage(ctx: Ctx, message?: { kind: "ok" | "bad"; text: string }): void {
  const membership = memberContext(ctx);
  if (membership === undefined || ctx.identity?.userId === undefined) return;
  const profile = paymentProfileForUser(ctx.db, ctx.identity.userId);
  const notice = message === undefined ? "" : banner(message.kind, `<p>${esc(message.text)}</p>`);
  ctx.html(memberLayout(
    membership,
    `/chapter/${membership.chapterId}/payment-details`,
    "Payment details",
    `${notice}
      <p>Your bank details are private to your account. Other chapter users cannot select, view, or reuse them.</p>
      ${profile?.hasBankDetails === true
        ? banner("ok", `<p>Complete details are saved for <strong>${esc(profile.name)}</strong> (${esc(profile.bankDetailsHint)}). Enter all fields below only when you want to replace them.</p>`)
        : banner("warn", `<p>Add complete UK bank details before claiming an expense.</p>`)}
      <form method="post" action="/chapter/${encodeURIComponent(membership.chapterId)}/payment-details">
        <label>Account-holder name</label><input name="accountName" autocomplete="name" required maxlength="100">
        <label>Sort code</label><input name="sortCode" inputmode="numeric" autocomplete="off" required placeholder="12-34-56">
        <label>Account number</label><input name="accountNumber" inputmode="numeric" autocomplete="off" required placeholder="12345678">
        <p class="actions"><button type="submit">${profile?.hasBankDetails === true ? "Replace payment details" : "Save payment details"}</button></p>
      </form>`,
  ));
}

async function saveMemberPaymentDetails(ctx: Ctx): Promise<void> {
  const membership = memberContext(ctx);
  if (membership === undefined || ctx.identity?.userId === undefined) return;
  const form = await ctx.form();
  try {
    upsertPaymentProfile(ctx.db, {
      ownerUserId: ctx.identity.userId,
      chapterId: membership.chapterId,
      email: ctx.identity.email,
      details: {
        accountName: form["accountName"] ?? "",
        sortCode: form["sortCode"] ?? "",
        accountNumber: form["accountNumber"] ?? "",
      },
    });
    memberPaymentDetailsPage(ctx, { kind: "ok", text: "Your private payment details have been saved." });
  } catch (error) {
    memberPaymentDetailsPage(ctx, { kind: "bad", text: error instanceof Error ? error.message : String(error) });
  }
}

function memberExpenseForm(ctx: Ctx, error?: string, values: Record<string, string> = {}): void {
  const membership = memberContext(ctx);
  if (membership === undefined || ctx.identity?.userId === undefined) return;
  const profile = paymentProfileForUser(ctx.db, ctx.identity.userId);
  if (profile?.hasBankDetails !== true) {
    ctx.html(memberLayout(
      membership,
      `/chapter/${membership.chapterId}/submit`,
      "Claim an expense",
      `${error === undefined ? "" : banner("bad", `<p>${esc(error)}</p>`)}
       ${banner("warn", `<p>Add your private payment details before starting a claim.</p>`)}
       <p><a class="button" href="/chapter/${encodeURIComponent(membership.chapterId)}/payment-details">Add payment details</a></p>`,
    ));
    return;
  }
  ctx.html(memberLayout(membership, `/chapter/${membership.chapterId}/submit`, "Claim an expense", `${error ? banner("bad", `<p>${esc(error)}</p>`) : ""}
    <p>Step 1 of 2. Upload a receipt; you will see its judgement before anything is submitted.</p>
    <p class="muted"><strong>All fields are required unless marked optional.</strong></p>
    <p><strong>Payment destination:</strong> ${esc(profile.name)} <span class="muted">${esc(profile.bankDetailsHint)}</span> · <a href="/chapter/${encodeURIComponent(membership.chapterId)}/payment-details">change</a></p>
    <form method="post" action="/chapter/${encodeURIComponent(membership.chapterId)}/submit/expense" enctype="multipart/form-data">
      <label for="amount">Amount</label><input id="amount" name="amountPounds" inputmode="decimal" placeholder="£0.00" required value="${esc(values["amountPounds"] ?? "")}">
      <label for="purpose">What was the expense for?</label><textarea id="purpose" name="purpose" required maxlength="1000">${esc(values["purpose"] ?? "")}</textarea>
      <label for="receipt">Receipt</label><input id="receipt" type="file" name="receiptFile" accept="${esc([...ALLOWED_RECEIPT_MEDIA_TYPES].join(","))}" required><p class="muted">Photo, screenshot, or PDF up to ${Math.floor(MAX_FILE_BYTES / 1024 / 1024)} MB.</p>
      <details class="receipt-help"><summary>What counts as a receipt?</summary>
        <p>Upload a shop or online receipt, or a paid invoice, that clearly shows:</p>
        <ul><li>the shop or supplier;</li><li>what was bought;</li><li>the purchase date; and</li><li>the total paid and currency.</li></ul>
        <p>An order confirmation, quote, shopping basket or bank-payment screenshot is not normally enough on its own. If your evidence is unusual, upload the best document you have. The next step will explain any warning and let you ask the national team to review it.</p>
      </details>
      <details><summary>Add another supporting link (optional)</summary><label>HTTPS link <span class="muted">(optional)</span></label><input type="url" name="receiptUrl" value="${esc(values["receiptUrl"] ?? "")}"></details>
      <p class="actions"><button type="submit">Check receipt</button></p>
    </form>`));
}

function judgeDraftReceipt(ctx: Ctx, receiptId: number, amountPence: number): { judgement: ReceiptJudgement; reasons: string } {
  const receipt = getReceipt(ctx.db, receiptId);
  if (receipt === undefined || receipt.extractionStatus !== "ok" || receipt.extractedJson === "") {
    return { judgement: "manual_review", reasons: "Automated receipt reading was unavailable; a national officer must review the document." };
  }
  try {
    const extracted = parseExtractionJson(receipt.extractedJson);
    let extractedAmount: number | undefined;
    try { if (extracted.totalAmount !== null) extractedAmount = parsePounds(extracted.totalAmount); } catch { /* handled below */ }
    const hardFailures: string[] = [];
    if (!["receipt", "paid_invoice"].includes(extracted.documentType)) hardFailures.push(`document type: ${extracted.documentType.replaceAll("_", " ")}`);
    if (!extracted.isReadable) hardFailures.push("document is not readable");
    if (extractedAmount !== amountPence) hardFailures.push("printed total does not match the claim amount");
    if (hardFailures.length > 0) return { judgement: "likely_not_receipt", reasons: hardFailures.join("; ") };
    const gaps: string[] = [];
    if (extracted.isAmbiguous || extracted.ambiguityReasons.length > 0) gaps.push("document is ambiguous");
    if (extracted.currency?.trim().toUpperCase() !== "GBP") gaps.push("GBP is not evidenced");
    if (extracted.merchant === null || extracted.transactionDate === null) gaps.push("merchant or date is missing");
    return gaps.length === 0
      ? { judgement: "looks_valid", reasons: "Readable receipt or paid invoice; amount and core evidence match." }
      : { judgement: "manual_review", reasons: gaps.join("; ") };
  } catch {
    return { judgement: "manual_review", reasons: "Receipt reading could not be interpreted safely." };
  }
}

function renderExpenseReview(
  ctx: Ctx,
  membership: ChapterMembership,
  draft: { token: string; amountPence: number; purpose: string; receiptId: number; judgement: ReceiptJudgement; reasons: string },
  error?: string,
): void {
  const warning = draft.judgement === "looks_valid"
    ? banner("ok", `<p><strong>Looks like a valid receipt.</strong> ${esc(draft.reasons)}</p>`)
    : draft.judgement === "manual_review"
      ? banner("warn", `<p><strong>This needs manual review.</strong> ${esc(draft.reasons)}</p>`)
      : banner("bad", `<p><strong>This is likely not a receipt.</strong> ${esc(draft.reasons)}</p>`);
  ctx.html(memberLayout(membership, `/chapter/${membership.chapterId}/submit`, "Review expense claim", `
    ${error === undefined ? "" : banner("bad", `<p>${esc(error)}</p>`)}${warning}
    <p><strong>Amount:</strong> ${money(draft.amountPence)}</p>
    <p><strong>Purpose:</strong> ${esc(draft.purpose)}</p>
    <p><a href="/chapter/${encodeURIComponent(membership.chapterId)}/receipt/${draft.receiptId}">Open uploaded document</a></p>
    <form method="post" action="/chapter/${encodeURIComponent(membership.chapterId)}/submit/expense/final">
      <input type="hidden" name="draftToken" value="${esc(draft.token)}">
      ${draft.judgement === "looks_valid" ? "" : `<label><input type="checkbox" name="receiptWarningAcknowledged" value="yes" required> I have reviewed this warning and still want the national team to consider the claim.</label>`}
      ${draft.judgement === "likely_not_receipt" ? `<label>Why should this document still be considered?</label><textarea name="receiptWarningExplanation" required maxlength="1000"></textarea>` : ""}
      <p class="actions"><button type="submit">Submit claim</button> <a href="/chapter/${encodeURIComponent(membership.chapterId)}/submit/expense">Start again</a></p>
    </form>`));
}

async function prepareMemberExpense(ctx: Ctx): Promise<void> {
  const membership = memberContext(ctx);
  if (membership === undefined || ctx.identity?.userId === undefined) return;
  let form: Record<string, string> = {};
  try {
    if (paymentProfileForUser(ctx.db, ctx.identity.userId)?.hasBankDetails !== true) throw new Error("Add complete payment details first.");
    const recentDrafts = ctx.db.prepare(
      "SELECT COUNT(*) AS count FROM expense_drafts WHERE user_id=? AND julianday(created_at)>=julianday('now','-1 hour')",
    ).get(ctx.identity.userId) as { count: number };
    if (recentDrafts.count >= 5) throw new Error("You have checked several receipts recently. Wait an hour before trying another upload.");
    const parsed = await parseMultipart(ctx.req);
    form = parsed.fields;
    ctx.validateCsrf(form);
    const files = parsed.files.filter((file) => file.fieldName === "receiptFile");
    if (files.length !== 1) throw new Error("Choose one receipt file.");
    const amountPence = parsePounds((form["amountPounds"] ?? "").trim());
    if (amountPence <= 0) throw new Error("The amount must be greater than zero.");
    const purpose = (form["purpose"] ?? "").trim();
    if (purpose === "") throw new Error("Tell us what the expense was for.");
    const stored = storeReceipt(ctx.db, {
      bytes: files[0]!.bytes,
      filename: files[0]!.filename,
      mediaType: files[0]!.mediaType,
      uploadedBy: `${ctx.identity.name} <${ctx.identity.email}>`,
    });
    const derivative = parsed.files.find((file) => file.fieldName === "receiptDerivative");
    if (derivative !== undefined) attachBrowserDerivative(ctx.db, stored.id, derivative.bytes);
    await extractReceipt(ctx.db, stored.id);
    const judged = judgeDraftReceipt(ctx, stored.id, amountPence);
    const token = randomBytes(32).toString("base64url");
    const createdAt = nowIso();
    const expiresAt = new Date(Date.now() + 60 * 60_000).toISOString();
    ctx.db.prepare(
      `INSERT INTO expense_drafts
         (token,user_id,chapter_id,amount_pence,purpose,receipt_url,receipt_id,receipt_sha256,
          receipt_judgement,receipt_judgement_reasons,created_at,expires_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(token, ctx.identity.userId, membership.chapterId, amountPence, purpose, (form["receiptUrl"] ?? "").trim(), stored.id, stored.sha256, judged.judgement, judged.reasons, createdAt, expiresAt);
    renderExpenseReview(ctx, membership, { token, amountPence, purpose, receiptId: stored.id, ...judged });
  } catch (error) {
    memberExpenseForm(ctx, error instanceof Error ? error.message : String(error), form);
  }
}

async function finaliseMemberExpense(ctx: Ctx): Promise<void> {
  const membership = memberContext(ctx);
  if (membership === undefined || ctx.identity?.userId === undefined) return;
  const form = await ctx.form();
  const token = (form["draftToken"] ?? "").trim();
  const draft = ctx.db.prepare(
    `SELECT token,amount_pence AS amountPence,purpose,receipt_url AS receiptUrl,receipt_id AS receiptId,
            receipt_sha256 AS receiptSha256,receipt_judgement AS judgement,
            receipt_judgement_reasons AS reasons
       FROM expense_drafts
      WHERE token=? AND user_id=? AND chapter_id=? AND expires_at>=? AND submitted_request_id IS NULL`,
  ).get(token, ctx.identity.userId, membership.chapterId, nowIso()) as {
    token: string; amountPence: number; purpose: string; receiptUrl: string; receiptId: number;
    receiptSha256: string; judgement: ReceiptJudgement; reasons: string;
  } | undefined;
  if (draft === undefined) {
    memberExpenseForm(ctx, "This review has expired or was already submitted. Start a fresh claim.");
    return;
  }
  try {
    const result = transact(ctx.db, () => {
      const profile = paymentProfileForUser(ctx.db, ctx.identity!.userId!);
      if (profile?.hasBankDetails !== true) throw new Error("Your payment details are incomplete. Add them again before submitting.");
      const destinationVersionId = createPaymentDestinationVersion(ctx.db, ctx.identity!.userId!);
      const submitted = submitRequest(ctx.db, {
        chapterId: membership.chapterId,
        requesterName: ctx.identity!.name || ctx.identity!.email,
        requesterEmail: ctx.identity!.email,
        payeeId: profile.id,
        paymentDestinationVersionId: destinationVersionId,
        paymentDestinationRequired: true,
        amountPence: draft.amountPence,
        purpose: draft.purpose,
        receiptUrl: draft.receiptUrl,
        receiptId: draft.receiptId,
        receiptSha256: draft.receiptSha256,
        receiptJudgement: draft.judgement,
        receiptJudgementReasons: draft.reasons,
        receiptWarningAcknowledged: form["receiptWarningAcknowledged"] === "yes",
        receiptWarningExplanation: form["receiptWarningExplanation"] ?? "",
      });
      ctx.db.prepare("UPDATE expense_drafts SET submitted_request_id=? WHERE token=?").run(submitted.id, draft.token);
      ctx.db.prepare("UPDATE receipts SET request_id=COALESCE(request_id,?) WHERE id=?").run(submitted.id, draft.receiptId);
      return submitted;
    });
    const duplicate = result.duplicateWarnings.length === 0 ? "" : banner("warn", `<p>This may duplicate an earlier claim. It has been flagged for national review.</p>`);
    ctx.html(memberLayout(membership, `/chapter/${membership.chapterId}/submit`, "Request sent", `${banner("ok", `<p><strong>${esc(result.ref)}</strong> is waiting for review.</p>`)}${duplicate}<p><a class="button" href="/chapter/${encodeURIComponent(membership.chapterId)}">Back to chapter overview</a></p>`));
  } catch (error) {
    renderExpenseReview(ctx, membership, draft, error instanceof Error ? error.message : String(error));
  }
}

function memberReceiptFile(ctx: Ctx): void {
  const membership = memberContext(ctx);
  const userId = ctx.identity?.userId;
  const receiptId = Number(ctx.params["id"]);
  if (membership === undefined || userId === undefined || !Number.isInteger(receiptId) || receiptId <= 0) return;
  const owned = ctx.db.prepare(
    "SELECT 1 FROM expense_drafts WHERE receipt_id=? AND user_id=? AND chapter_id=? LIMIT 1",
  ).get(receiptId, userId, membership.chapterId);
  const receipt = owned === undefined ? undefined : getReceipt(ctx.db, receiptId);
  if (receipt === undefined) {
    ctx.text("Not found.", 404);
    return;
  }
  const bytes = readReceiptBytes(ctx.db, receiptId);
  ctx.res.writeHead(200, {
    "content-type": receipt.mediaType,
    "content-disposition": `${receipt.mediaType === "application/pdf" ? "attachment" : "inline"}; filename="receipt-${receiptId}.${receipt.mediaType === "application/pdf" ? "pdf" : "img"}"`,
    "content-security-policy": "sandbox; default-src 'none'",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  ctx.res.end(bytes);
}

function caseForm(ctx:Ctx,kind:"incoming_payment"|"question",error?:string,values:Record<string,string>={}):void{
  const m=memberContext(ctx);if(m===undefined)return;const incoming=kind==="incoming_payment";const slug=incoming?"incoming":"question";
  ctx.html(memberLayout(m,`/chapter/${m.chapterId}/submit`,incoming?"Tell us about money coming in":"Ask the national team",`${error?banner("bad",`<p>${esc(error)}</p>`):""}<form method="post" action="/chapter/${encodeURIComponent(m.chapterId)}/submit/${slug}" enctype="multipart/form-data">
    <p class="muted"><strong>All fields are required unless marked optional.</strong></p>
    ${incoming?`<label>Sponsor or payer name</label><input name="payerName" required value="${esc(values["payerName"]??"")}"><label>Expected amount <span class="muted">(optional — leave blank if unknown)</span></label><input name="expectedAmount" inputmode="decimal" value="${esc(values["expectedAmount"]??"")}"><label>Expected date <span class="muted">(optional)</span></label><input type="date" name="expectedDate" value="${esc(values["expectedDate"]??"")}"><label>Purpose or restriction</label><textarea name="purposeRestriction" required>${esc(values["purposeRestriction"]??"")}</textarea><label>Payment reference the sponsor will use</label><input name="paymentReference" required value="${esc(values["paymentReference"]??"")}"><label>Note for the Treasurer <span class="muted">(optional)</span></label><textarea name="note">${esc(values["note"]??"")}</textarea>`:`<label>Subject or category</label><input name="subject" required value="${esc(values["subject"]??"")}"><label>Question or request</label><textarea name="body" required>${esc(values["body"]??"")}</textarea>`}
    <label>Supporting document <span class="muted">(optional)</span></label><input type="file" name="attachment" accept="${esc([...ALLOWED_RECEIPT_MEDIA_TYPES].join(","))}"><p class="actions"><button type="submit">Send</button></p></form>`));
}

async function submitCase(ctx:Ctx,kind:"incoming_payment"|"question"):Promise<void>{const m=memberContext(ctx);if(m===undefined)return;let form:Record<string,string>={};try{const parsed=await parseMultipart(ctx.req);form=parsed.fields;ctx.validateCsrf(form);const amount=(form["expectedAmount"]??"").trim();const item=transact(ctx.db,()=>{let attachmentReceiptId:number|undefined;const file=parsed.files.find(f=>f.fieldName==="attachment");if(file!==undefined)attachmentReceiptId=storeReceipt(ctx.db,{bytes:file.bytes,filename:file.filename,mediaType:file.mediaType,uploadedBy:ctx.identity!.email}).id;return submitChapterCase(ctx.db,{chapterId:m.chapterId,userId:ctx.identity!.userId!,kind,subject:(form["subject"]??"").trim(),body:(form["body"]??"").trim(),payerName:(form["payerName"]??"").trim(),...(amount!==""?{expectedAmountPence:parsePounds(amount)}:{}),...((form["expectedDate"]??"").trim()!==""?{expectedDate:(form["expectedDate"]??"").trim()}:{}),purposeRestriction:(form["purposeRestriction"]??"").trim(),paymentReference:(form["paymentReference"]??"").trim(),note:(form["note"]??"").trim(),...(attachmentReceiptId!==undefined?{attachmentReceiptId}:{})});});ctx.html(memberLayout(m,`/chapter/${m.chapterId}/submit`,"Sent",`${banner("ok",`<p><strong>${esc(item.ref)}</strong> has been sent to the national team.</p>`)}<p><a class="button" href="/chapter/${encodeURIComponent(m.chapterId)}">Back to chapter overview</a></p>`));}catch(error){caseForm(ctx,kind,error instanceof Error?error.message:String(error),form);}}

function activityPage(ctx:Ctx):void{const m=memberContext(ctx);if(m===undefined)return;const requests=listRequests(ctx.db,{chapterId:m.chapterId}).map(r=>({at:r.submittedAt,type:"Expense claim",description:r.purpose,amount:r.amountPence,status:plainRequestStatus(r),balance:undefined as number|undefined}));const chapterCases=listChapterCases(ctx.db,{chapterId:m.chapterId});const cases=chapterCases.map(c=>({at:c.createdAt,type:c.kind==="incoming_payment"?"Money coming in":"Question",description:c.kind==="incoming_payment"?c.payerName:c.subject,amount:c.expectedAmountPence,status:CASE_STATUS_LABELS[c.status],balance:undefined as number|undefined}));const replies=chapterCases.flatMap(c=>listChapterCaseEvents(ctx.db,c.id,true).map(event=>({at:event.at,type:`National reply · ${c.ref}`,description:event.note,amount:undefined,status:CASE_STATUS_LABELS[c.status],balance:undefined as number|undefined})));const tx=chapterTransactions(ctx.db,m.chapterId,100).map(t=>({at:t.entryDate,type:t.amountPence>=0?"Payment received":"Payment",description:t.description,amount:t.amountPence,status:"Recorded",balance:t.runningBalancePence}));const rows=[...requests,...cases,...replies,...tx].sort((a,b)=>b.at.localeCompare(a.at));ctx.html(memberLayout(m,`/chapter/${m.chapterId}/activity`,"Activity",`<div class="card hero-value"><div class="label">Money available now</div><div class="value">${money(totalSpendable(ctx.db,m.chapterId))}</div><div class="note">Live from the ledger</div></div><p class="muted">A running balance appears only after recorded money movements; submissions do not change the balance until the bank transaction is imported and matched.</p>${table(["Date","Type","Description","Amount","Available after","Status"],rows.map(i=>[esc(formatUkDate(i.at)),esc(i.type),esc(i.description),i.amount===undefined?"":money(i.amount),i.balance===undefined?"":`<strong>${money(i.balance)}</strong>`,`<span class="pill">${esc(i.status)}</span>`]))}`));}

// ---------------------------------------------------------------- routes

export const portalRoutes: readonly Route[] = [
  { method: "GET", path: "/chapter/:chapterId", access: "chapter_member", handle: authenticatedOverview },
  { method: "GET", path: "/chapter/:chapterId/submit", access: "chapter_member", handle: submitHub },
  { method: "GET", path: "/chapter/:chapterId/submit/expense", access: "chapter_member", handle: (ctx)=>memberExpenseForm(ctx) },
  { method: "POST", path: "/chapter/:chapterId/submit/expense", access: "chapter_member", handle: prepareMemberExpense },
  { method: "POST", path: "/chapter/:chapterId/submit/expense/final", access: "chapter_member", handle: finaliseMemberExpense },
  { method: "GET", path: "/chapter/:chapterId/payment-details", access: "chapter_member", handle: (ctx)=>memberPaymentDetailsPage(ctx) },
  { method: "POST", path: "/chapter/:chapterId/payment-details", access: "chapter_member", handle: saveMemberPaymentDetails },
  { method: "GET", path: "/chapter/:chapterId/receipt/:id", access: "chapter_member", handle: memberReceiptFile },
  { method: "GET", path: "/chapter/:chapterId/submit/incoming", access: "chapter_member", handle: (ctx)=>caseForm(ctx,"incoming_payment") },
  { method: "POST", path: "/chapter/:chapterId/submit/incoming", access: "chapter_member", handle: (ctx)=>submitCase(ctx,"incoming_payment") },
  { method: "GET", path: "/chapter/:chapterId/submit/question", access: "chapter_member", handle: (ctx)=>caseForm(ctx,"question") },
  { method: "POST", path: "/chapter/:chapterId/submit/question", access: "chapter_member", handle: (ctx)=>submitCase(ctx,"question") },
  { method: "GET", path: "/chapter/:chapterId/activity", access: "chapter_member", handle: activityPage },
  { method: "GET", path: "/portal/:token", access: "public", handle: (ctx) => balancePage(ctx, ctx.params["token"] ?? "") },
  {
    method: "GET",
    path: "/portal/:token/request",
    access: "public",
    handle: (ctx) => invalidPage(ctx, "Shared chapter links are read-only. Sign in with your own invited account to claim an expense."),
  },
  {
    method: "POST",
    path: "/portal/:token/request",
    access: "public",
    handle: (ctx) => invalidPage(ctx, "Shared chapter links can no longer submit expense claims."),
  },
];

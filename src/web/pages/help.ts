import { activeMembershipForUser, activeMembershipsForUser } from "../../domain/chapter-memberships.ts";
import type { ChapterMembership } from "../../domain/chapter-memberships.ts";
import type { Ctx, Route } from "../server.ts";
import { chapterNav, esc, layout, TREASURER_NAV } from "../html.ts";
import { contextualBrand } from "../branding.ts";
import { formatPence } from "../../core/money.ts";
import { getPenceSetting } from "../../domain/settings.ts";

const FAQS: readonly [string, string][] = [
  ["What can I see in the chapter portal?", "You can see your chapter’s money available, submissions, and recent financial activity. Personal bank details and staff-only accounting records are kept out of the portal."],
  ["Can I see another chapter's money?", "No. Your account is linked only to approved chapters, and every page checks that link again. If you help more than one chapter, you can deliberately choose between only those chapters."],
  ["How do I claim an expense?", "Choose Submit, then Claim an expense. Add the amount and purpose, upload your receipt, confirm who should be paid, and review everything before sending."],
  ["What counts as a receipt?", "Use a shop receipt, supplier invoice, or other document that clearly shows what was bought, the date, and the amount. You can upload a photo, screenshot, HEIC image, or PDF; keep the original until the claim is complete."],
  ["How long will a reimbursement take?", "The national team aims to pay an approved claim within seven days. Your Activity page shows the latest status, and the team will contact you if more information is needed."],
  ["How do I tell Raise about sponsorship or incoming money?", "Choose Submit, then Tell us about money coming in. This helps the national team recognise the payment when it reaches the bank; it does not change your balance until the real payment is matched."],
  ["What should I use ‘Ask the national team’ for?", "Use it for any chapter finance question that is not an expense claim or expected payment—for example, an unfamiliar transaction, a spending rule, or a correction."],
  ["Why do I need training and when does it expire?", "Expense training protects chapter money and explains the evidence Raise must keep. A pass is valid for 365 days, while chapter access is reset separately on 1 August."],
  ["What happens when my access expires?", "Your account and history are preserved, but chapter information is locked. Chapter access is revoked automatically on 1 August; the national team can invite approved leaders for the new year."],
  ["Who can see my bank details and receipt?", "Only authorised national finance team members can access payment details and receipts. Bank details are encrypted, excluded from exports, and removed under Raise’s retention rules."],
  ["Who should I contact if something looks wrong?", "Use Ask the national team from Submit, or email treasurer@joinraise.org if you cannot sign in. Include the submission reference when you have one, but never email full bank details."],
];

type ShareLink = {
  readonly id: string;
  readonly title: string;
  readonly note: string;
  readonly value: string;
  readonly actionLabel: string;
};

export function publicBaseUrl(ctx: Pick<Ctx, "req">): string {
  const configured = (process.env["RAISE_PUBLIC_URL"] ?? "").trim().replace(/\/$/, "");
  if (configured !== "") {
    try { return new URL(configured).origin; } catch { /* fall through to this request */ }
  }
  const host = ctx.req.headers.host ?? "";
  if (!/^[A-Za-z0-9.:[\]-]+$/.test(host)) return "";
  const forwarded = ctx.req.headers["x-forwarded-proto"];
  const protocol = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim() === "https" ? "https" : "http";
  return `${protocol}://${host}`;
}

function absolute(ctx: Pick<Ctx, "req">, path: string): string {
  return `${publicBaseUrl(ctx)}${path}`;
}

function shareCard(item: ShareLink, copyable: boolean): string {
  const href = item.id === "email" ? `mailto:${item.value}` : item.value;
  const openInNewTab = item.id === "email" ? "" : ` target="_blank" rel="noopener"`;
  const actionLabel = item.id === "email" ? item.actionLabel : `${item.actionLabel} (opens in a new tab)`;
  const copy = copyable
    ? `<div class="share-copy"><input id="share-${esc(item.id)}" value="${esc(item.value)}" readonly aria-label="${esc(item.title)} link"><button type="button" data-copy-link="share-${esc(item.id)}">Copy</button></div><span class="copy-status" id="share-${esc(item.id)}-status" aria-live="polite"></span>`
    : "";
  return `<article class="share-card"><h3>${esc(item.title)}</h3><p>${esc(item.note)}</p><p class="share-action"><a class="button secondary-link" href="${esc(href)}"${openInNewTab} aria-label="${esc(actionLabel)}">${esc(item.actionLabel)}</a></p>${copy}</article>`;
}

function publicLinks(ctx: Ctx, chapterId?: string): ShareLink[] {
  const chapterQuery = chapterId === undefined ? "" : `?chapter=${encodeURIComponent(chapterId)}`;
  const signInPath = chapterId === undefined ? "/login" : `/login?next=${encodeURIComponent(`/chapter/${chapterId}`)}`;
  return [
    { id: "guide", title: "Current chapter-finance guide", note: "The live rules for requests, receipts, approval and incoming money.", value: absolute(ctx, `/help/chapter-finance-guide${chapterQuery}`), actionLabel: "Open the guide" },
    { id: "help", title: "Help for chapter leaders", note: "Answers about expenses, sponsorship, access, receipts, and privacy.", value: absolute(ctx, `/help${chapterQuery}`), actionLabel: "Open chapter help" },
    { id: "training", title: "Expense training", note: "The guided training chapter leaders complete before using the portal.", value: absolute(ctx, `/training${chapterQuery}`), actionLabel: "Start training" },
    { id: "signin", title: "Sign in", note: "The starting point for invited chapter leaders and national staff.", value: absolute(ctx, signInPath), actionLabel: "Open sign in" },
    { id: "privacy", title: "Privacy notice", note: "How Raise uses and protects treasury information.", value: absolute(ctx, `/privacy${chapterQuery}`), actionLabel: "Read the privacy notice" },
    { id: "email", title: "Treasurer email", note: "For someone who cannot sign in or needs personal help.", value: "treasurer@joinraise.org", actionLabel: "Email the Treasurer" },
  ];
}

function chapterFinanceGuide(ctx: Ctx): void {
  const membership = chapterContext(ctx);
  const staff = ctx.identity?.role === "treasurer" || ctx.identity?.role === "president" || ctx.identity?.role === "director";
  const nav = staff ? TREASURER_NAV : membership === undefined ? undefined : chapterNav(membership.chapterId);
  // The threshold is a Settings knob, so the guide has to read it rather than
  // state a figure: a chapter leader reading £200 here after it moved would be
  // told the wrong rule by the app's own documentation.
  const threshold = formatPence(getPenceSetting(ctx.db, "approval.director_threshold_pence"));
  ctx.html(layout({
    title: "Chapter-finance guide",
    subtitle: "The approval rules this app enforces.",
    body: `
      <p><strong>This guide explains how chapter spending works in this app.</strong> It does not move money or promise that a request will be approved.</p>
      <h2>Before spending</h2>
      <ul>
        <li>Use chapter money only for a proper Raise purpose and check the chapter balance first.</li>
        <li>There is no chapter-member request cap and no mentor or chapter-peer pre-approval step.</li>
        <li>If you are unsure, use <a href="${membership === undefined ? "/login" : `/chapter/${encodeURIComponent(membership.chapterId)}/submit/question`}">Ask the national team</a> before committing the money.</li>
      </ul>
      <h2>Claiming an expense</h2>
      <ul>
        <li>Sign in with your invited Google account, keep your private payment profile complete, and upload the original receipt or invoice.</li>
        <li>Check the extracted merchant, date, currency and total yourself. If the file may not be a receipt, acknowledge the warning and explain it; the system never approves evidence automatically.</li>
        <li>A Treasurer or President reviews every request. Below ${esc(threshold)} one national officer may approve. At ${esc(threshold)} or more, one Treasurer and one President must approve as two different people. Nobody may approve their own claim.</li>
        <li>An approved claim is normally paid within seven days. Payment and later bank matching are separate recorded steps.</li>
      </ul>
      <h2>Money coming in</h2>
      <p>Send an incoming-money notice with the expected amount, date and reference. The notice does not change the chapter balance: money is received only when the real Co-op transaction is imported and linked.</p>
      <h2>Privacy and access</h2>
      <p>Your payment details belong to your account, not to the chapter. They are encrypted, masked on ordinary pages and frozen separately for each submitted claim. Never put a full sort code or account number in a question, email or notes field. Chapter access resets on 1 August; training remains valid for 365 days.</p>
      <p><a href="/privacy">Read the privacy notice</a> · <a href="mailto:treasurer@joinraise.org">Contact the Treasurer if you cannot sign in</a></p>`,
    ...(nav === undefined ? {} : { nav }),
    brand: contextualBrand(ctx),
    ...(staff ? { active: "/more" } : membership === undefined ? {} : {
      active: "/help",
      homeHref: `/chapter/${encodeURIComponent(membership.chapterId)}`,
      chapterName: membership.chapterName,
      chapterMode: true,
    }),
  }));
}

function publicChapterContext(ctx: Ctx): string | undefined {
  if (ctx.identity !== undefined) return undefined;
  const requested = (ctx.query.get("chapter") ?? "").trim();
  if (requested === "") return undefined;
  return ctx.db.prepare("SELECT id FROM chapters WHERE id = ?").get(requested) === undefined ? undefined : requested;
}

function chapterContext(ctx: Ctx): ChapterMembership | undefined {
  const userId = ctx.identity?.userId;
  if (ctx.identity?.role !== "chapter_leader" || userId === undefined) return undefined;
  const requested = (ctx.query.get("chapter") ?? "").trim();
  if (requested !== "") return activeMembershipForUser(ctx.db, userId, requested);
  return activeMembershipsForUser(ctx.db, userId)[0];
}

function chapterTools(membership: ChapterMembership): string {
  const root = `/chapter/${encodeURIComponent(membership.chapterId)}`;
  return `<h2>Your ${esc(membership.chapterName)} links</h2><div class="workflow-grid">
    <article class="workflow-card"><h3>Claim an expense</h3><p>Request reimbursement and upload the receipt.</p><a class="button secondary-link" href="${root}/submit/expense">Start a claim</a></article>
    <article class="workflow-card"><h3>Money coming in</h3><p>Tell the national team about sponsorship or another expected payment.</p><a class="button secondary-link" href="${root}/submit/incoming">Send a notice</a></article>
    <article class="workflow-card"><h3>Anything else</h3><p>Ask a question or request a correction.</p><a class="button secondary-link" href="${root}/submit/question">Ask the team</a></article>
  </div>`;
}

function staffTools(): string {
  return `<h2 id="record-money">How money gets recorded</h2><div class="workflow-grid">
    <article class="workflow-card"><h3>Expense claim</h3><p>Review the request first, make the approved payment in Co-op, then import the statement and match it.</p><a class="button secondary-link" href="/requests">Open reimbursements</a></article>
    <article class="workflow-card"><h3>Money coming in</h3><p>A chapter can send an expected-payment notice. Once the money reaches Co-op, import it and match or allocate it.</p><a class="button secondary-link" href="/money/submissions">Open notices</a></article>
    <article class="workflow-card"><h3>Other bank movement</h3><p>Make or receive the real payment in Co-op, import the latest CSV, then classify the unmatched row.</p><a class="button secondary-link" href="/bank">Open bank matching</a></article>
  </div><p class="muted">This website does not move money in the bank and there is no live bank feed. A bank transaction appears here after the Co-op CSV is imported.</p>
  <h2>Staff shortcuts</h2><div class="hub-grid">
    <a class="hub-link" href="/chapters"><strong>Invite a chapter leader</strong><span>Issue a personal, email-bound portal invitation.</span></a>
    <a class="hub-link" href="/spending"><strong>Review spending</strong><span>See operations spending separately from money passed onward.</span></a>
    <a class="hub-link" href="/budget"><strong>Budget</strong><span>Compare plans with actual expenditure and review prior years.</span></a>
    <a class="hub-link" href="/training/register"><strong>Training register</strong><span>Check who has completed training and when it expires.</span></a>
  </div>`;
}

function helpPage(ctx: Ctx): void {
  const membership = chapterContext(ctx);
  const staff = ctx.identity?.role === "treasurer" || ctx.identity?.role === "president" || ctx.identity?.role === "director";
  const shareChapterId = membership?.chapterId ?? publicChapterContext(ctx);
  const nav = staff ? TREASURER_NAV : membership === undefined ? undefined : chapterNav(membership.chapterId);
  const body = `${membership === undefined ? "" : chapterTools(membership)}
    ${staff ? `<h2>Links you can safely share</h2><p class="muted">Copy these instead of sending someone a staff page or an old portal link.</p>` : `<h2>Useful links</h2>`}
    <div class="share-grid">${publicLinks(ctx, shareChapterId).map((item) => shareCard(item, staff)).join("")}</div>
    ${staff ? staffTools() : ""}
    <h2>Frequently asked questions</h2>
    ${FAQS.map(([question, answer]) => `<details><summary>${esc(question)}</summary><p>${esc(answer)}</p></details>`).join("")}
    <p><a href="mailto:treasurer@joinraise.org">Still need help? Contact the Treasurer</a></p>
    ${staff ? `<script type="module" src="/assets/share-links.js"></script>` : ""}`;
  ctx.html(layout({
    title: "Help & useful links",
    subtitle: staff ? "Share the right link and quickly check how treasury tasks work." : "Short answers and the links you need.",
    body,
    ...(nav === undefined ? {} : { nav }),
    brand: contextualBrand(ctx),
    ...(staff ? { active: "/more" } : membership === undefined ? {} : { active: "/help", homeHref: `/chapter/${encodeURIComponent(membership.chapterId)}`, chapterName: membership.chapterName, chapterMode: true }),
  }));
}

export const helpRoutes: readonly Route[] = [
  { method: "GET", path: "/help", access: "public", handle: helpPage },
  { method: "GET", path: "/help/chapter-finance-guide", access: "public", handle: chapterFinanceGuide },
  { method: "GET", path: "/help/chapter-leaders", access: "public", handle: (ctx) => {
    const chapter = (ctx.query.get("chapter") ?? "").trim();
    ctx.redirect(chapter === "" ? "/help" : `/help?chapter=${encodeURIComponent(chapter)}`);
  } },
];

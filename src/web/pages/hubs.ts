import { financialYearEnd, financialYearOf, financialYearRangeLabel, financialYearStart, formatUkDate } from "../../core/dates.ts";
import { formatPence } from "../../core/money.ts";
import { activityItems, chapterActivityPosition, type ActivityItem, type ActivityMovement, type ChapterActivityBalance } from "../../domain/activity.ts";
import { listChapterRecords } from "../../domain/chapters.ts";
import { FUND_LABELS, type Fund } from "../../domain/funds.ts";
import { availableFinancialYears } from "../../domain/spending.ts";
import type { Route, Ctx } from "../server.ts";
import { esc, layout, money, TREASURER_NAV } from "../html.ts";

function hubCard(href: string, title: string, note: string): string {
  return `<a class="hub-link" href="${esc(href)}"><strong>${esc(title)}</strong><span>${esc(note)}</span></a>`;
}

function human(value: string): string {
  return value.replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function movementLabel(movement: ActivityMovement): string {
  if (movement === "in") return "Money in";
  if (movement === "out") return "Money out";
  return "Internal";
}

function itemAmount(item: ActivityItem): string {
  if(item.restatesHistory)return `<span class="activity-amount internal">Prior-period correction</span>`;
  if (item.movement === "in") return `<span class="activity-amount in">+${esc(formatPence(item.amountPence))}</span>`;
  if (item.movement === "out") return `<span class="activity-amount out">${money(-item.amountPence)}</span>`;
  return `<span class="activity-amount internal">${money(item.amountPence)} moved</span>`;
}

function allocationLabel(item: ActivityItem): string {
  const unique = new Map<string, string>();
  for (const row of item.allocations) {
    const key = `${row.chapterId}:${row.fund}:${row.category}`;
    unique.set(key, `${row.chapterName} · ${human(row.category)}`);
  }
  if (unique.size === 0) return `<span class="pill bad">Needs matching</span>`;
  return [...unique.values()].slice(0, 3).map((label) => `<span class="pill">${esc(label)}</span>`).join(" ") + (unique.size > 3 ? ` <span class="pill">+${unique.size - 3} more</span>` : "");
}

function activityCard(item: ActivityItem, balanceAfter?: ChapterActivityBalance): string {
  const icon = item.movement === "in" ? "↓" : item.movement === "out" ? "↑" : "↔";
  const allocations = item.allocations.length === 0
    ? `<p class="muted">This bank transaction has not yet been allocated. Open the bank record to match it.</p>`
    : `<div class="allocation-list">${item.allocations.map((row) => `<div><span><strong>${esc(row.chapterName)}</strong> · ${esc(FUND_LABELS[row.fund as Fund] ?? human(row.fund))}<small>${esc(human(row.category))} · ${esc(row.description)}</small>${row.needsReview === 1 ? `<span class="pill bad">Needs review</span>` : ""}</span><strong>${money(row.amountPence)}</strong></div>`).join("")}</div>`;
  const evidence = item.evidence.length === 0
    ? `<p class="muted">${item.restatesHistory?'Already reflected in the restated opening balance. The original entries and audit date are preserved.':'Recorded as an internal movement; it does not change the bank balance.'}</p>`
    : `<div class="actions">${item.evidence.map((link) => `<a class="button secondary-link" href="${esc(link.href)}">${esc(link.label)}</a>`).join("")}</div>`;
  return `<article class="activity-item">
    <div class="activity-icon ${item.movement}" aria-hidden="true">${icon}</div>
    <div class="activity-main">
      <div class="activity-title"><strong>${esc(item.title)}</strong>${itemAmount(item)}</div>
      <small>${esc(formatUkDate(item.entryDate))} · ${esc(item.typeLabel)}</small>
      ${balanceAfter === undefined ? "" : `<div class="activity-running-balance"><span>Available after this</span><strong>${money(balanceAfter.spendablePence)}</strong></div>`}
      <div class="activity-pills">${allocationLabel(item)}</div>
      <details><summary>Allocation &amp; evidence</summary>${allocations}${evidence}</details>
    </div>
  </article>`;
}

function monthLabel(iso: string): string {
  return new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${iso.slice(0, 7)}-01T00:00:00Z`));
}

function activityFeed(items: readonly ActivityItem[], balanceAfterItem?: ReadonlyMap<string, ChapterActivityBalance>): string {
  if (items.length === 0) return `<p class="empty">No activity matches this view.</p>`;
  const months = new Map<string, ActivityItem[]>();
  for (const item of items) {
    const key = item.entryDate.slice(0, 7);
    const group = months.get(key) ?? [];
    group.push(item);
    months.set(key, group);
  }
  return [...months.entries()].map(([month, rows]) => `<section class="activity-month"><h2>${esc(monthLabel(`${month}-01`))}</h2><div class="activity-feed">${rows.map((item) => activityCard(item, balanceAfterItem?.get(item.key))).join("")}</div></section>`).join("");
}

function chapterBalanceSummary(ctx: Ctx, financialYear: string, chapterId: string): { html: string; balanceAfterItem: ReadonlyMap<string, ChapterActivityBalance> } {
  const chapter = listChapterRecords(ctx.db, { includeClosed: true }).find((row) => row.id === chapterId)!;
  const position = chapterActivityPosition(ctx.db, chapterId, financialYear);
  const today = new Date().toISOString().slice(0, 10);
  const isClosedYear = financialYearEnd(financialYear) < today;
  const closingLabel = isClosedYear ? "Closing available" : "Live available";
  const closingNote = isClosedYear ? `At ${formatUkDate(financialYearEnd(financialYear))}` : `As at ${formatUkDate(position.asOfDate)}`;
  return {
    html: `<section class="chapter-statement-hero" aria-label="${esc(chapter.name)} balance summary">
      <div class="section-head"><div><span class="step-kicker">Chapter statement</span><h2>${esc(chapter.name)}</h2></div><a href="/chapters/${encodeURIComponent(chapterId)}">Open chapter</a></div>
      <div class="cards chapter-statement-cards">
        <div class="card"><div class="label">Opening available</div><div class="value">${money(position.opening.spendablePence)}</div><div class="note">At ${esc(formatUkDate(financialYearStart(financialYear)))}</div></div>
        <div class="card hero-value"><div class="label">${closingLabel}</div><div class="value">${money(position.closing.spendablePence)}</div><div class="note">${esc(closingNote)}</div></div>
        <div class="card"><div class="label">Held for onward payment</div><div class="value">${money(position.closing.liabilityPence)}</div><div class="note">Shown separately from spendable funds</div></div>
      </div>
      <p class="muted">Running balances below show this chapter&rsquo;s spendable position immediately after each recorded movement.</p>
    </section>`,
    balanceAfterItem: position.balanceAfterItem,
  };
}

function activityFilters(ctx: Ctx): {
  readonly financialYear: string;
  readonly chapterId?: string;
  readonly category?: string;
  readonly movement?: ActivityMovement;
  readonly search?: string;
} {
  const years = availableFinancialYears(ctx.db);
  const requestedYear = ctx.query.get("year") ?? years[0] ?? financialYearOf(new Date().toISOString().slice(0, 10));
  const financialYear = years.includes(requestedYear) ? requestedYear : years[0]!;
  const chapter = (ctx.query.get("chapter") ?? "").trim();
  const chapterId = listChapterRecords(ctx.db, { includeClosed: true }).some((row) => row.id === chapter) ? chapter : undefined;
  const categoryValue = (ctx.query.get("category") ?? "").trim();
  const category = categoryValue === "" || categoryValue.length > 100 ? undefined : categoryValue;
  const movementValue = ctx.query.get("movement");
  const movement = movementValue === "in" || movementValue === "out" || movementValue === "internal" ? movementValue : undefined;
  const searchValue = (ctx.query.get("q") ?? "").trim();
  const search = searchValue === "" ? undefined : searchValue.slice(0, 100);
  return { financialYear, ...(chapterId === undefined ? {} : { chapterId }), ...(category === undefined ? {} : { category }), ...(movement === undefined ? {} : { movement }), ...(search === undefined ? {} : { search }) };
}

function filterForm(ctx: Ctx, filters: ReturnType<typeof activityFilters>, categories: readonly string[]): string {
  const years = availableFinancialYears(ctx.db);
  const chapters = listChapterRecords(ctx.db, { includeClosed: true });
  return `<form method="get" action="/money" class="filter-bar activity-filter-bar">
    <div><label for="activity-year">Financial year <span class="muted">(1 Aug–31 Jul)</span></label><select id="activity-year" name="year">${years.map((year) => `<option value="${esc(year)}"${year === filters.financialYear ? " selected" : ""}>${esc(year)}</option>`).join("")}</select></div>
    <div><label for="activity-chapter">Chapter</label><select id="activity-chapter" name="chapter"><option value="">All chapters</option>${chapters.map((chapter) => `<option value="${esc(chapter.id)}"${chapter.id === filters.chapterId ? " selected" : ""}>${esc(chapter.name)}</option>`).join("")}</select></div>
    <div><label for="activity-movement">Movement</label><select id="activity-movement" name="movement"><option value="">Everything</option>${(["in", "out", "internal"] as const).map((movement) => `<option value="${movement}"${movement === filters.movement ? " selected" : ""}>${esc(movementLabel(movement))}</option>`).join("")}</select></div>
    <div><label for="activity-category">Type</label><select id="activity-category" name="category"><option value="">All types</option>${categories.map((category) => `<option value="${esc(category)}"${category === filters.category ? " selected" : ""}>${esc(human(category))}</option>`).join("")}</select></div>
    <div class="activity-search"><label for="activity-search">Search</label><input id="activity-search" name="q" value="${esc(filters.search ?? "")}" placeholder="Name, reference or description"></div>
    <button type="submit">Update view</button>
  </form>`;
}

function activityPage(ctx: Ctx): void {
  const filters = activityFilters(ctx);
  const all = activityItems(ctx.db, filters.financialYear);
  const categories = [...new Set(all.flatMap((item) => item.allocations.map((row) => row.category)))].sort();
  const items = activityItems(ctx.db, filters.financialYear, {
    ...(filters.chapterId === undefined ? {} : { chapterId: filters.chapterId }),
    ...(filters.category === undefined ? {} : { category: filters.category }),
    ...(filters.movement === undefined ? {} : { movement: filters.movement }),
    ...(filters.search === undefined ? {} : { search: filters.search }),
  });
  const chapterSummary = filters.chapterId === undefined ? undefined : chapterBalanceSummary(ctx, filters.financialYear, filters.chapterId);
  ctx.html(layout({
    title: "Activity",
    nav: TREASURER_NAV,
    active: "/money",
    subtitle: "Every cash transaction and internal movement, in one place.",
    body: `<div class="activity-shortcuts"><a href="/help#record-money">How to record money</a><a href="/requests">Reimbursements</a><a href="/money/submissions">Chapter submissions</a><a href="/bank">Bank matching</a><a href="/receipts">Receipts</a></div>
      ${filterForm(ctx, filters, categories)}
      ${chapterSummary?.html ?? ""}
      <p class="muted"><strong>FY${esc(filters.financialYear)}</strong> runs from ${esc(financialYearRangeLabel(filters.financialYear))}.</p>
      <div class="section-head"><h2>${items.length} movement${items.length === 1 ? "" : "s"}</h2><a href="/ledger">Open full ledger</a></div>
      ${activityFeed(items, chapterSummary?.balanceAfterItem)}`,
  }));
}

export const hubRoutes: readonly Route[] = [
  { method: "GET", path: "/money", access: "treasurer", handle: activityPage },
  {
    method: "GET",
    path: "/more",
    access: "treasurer",
    handle(ctx) {
      ctx.html(layout({
        title: "More",
        nav: TREASURER_NAV,
        active: "/more",
        subtitle: "Administration, reports, and less frequent tasks.",
        body: `<div class="hub-grid">
          ${hubCard("/help", "Help & useful links", "Share training and help links, or check how money should be recorded.")}
          ${hubCard("/reports", "Reports & diagnostics", "Accounts, reconciliation, exports, and system checks.")}
          ${hubCard("/training/register", "Training register", "Completions, imports, and recorded exceptions.")}
          ${hubCard("/users", "People & access", "Manage authorised finance team members.")}
          ${hubCard("/settings", "Settings", "Change policy and operational settings.")}
        </div>`,
      }));
    },
  },
];

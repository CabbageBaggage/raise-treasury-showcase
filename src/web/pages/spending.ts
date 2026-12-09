import type { Db } from "../../db/index.ts";
import { formatPence } from "../../core/money.ts";
import { financialYearOf, formatUkDate } from "../../core/dates.ts";
import { chapterNameFromDb, listChapterRecords } from "../../domain/chapters.ts";
import { availableFinancialYears, spendingSummary, spendingTransactions, type SpendingSlice, type SpendingSummary } from "../../domain/spending.ts";
import { esc, layout, money, table, TREASURER_NAV } from "../html.ts";
import type { Ctx, Route } from "../server.ts";

function humanCategory(value: string): string {
  return value.replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function compactMoney(pence: number): string {
  if (pence >= 100_000) {
    const thousands = pence / 100_000;
    return `£${thousands >= 10 ? Math.round(thousands) : thousands.toFixed(1)}k`;
  }
  return formatPence(pence);
}

function spendingLineChart(summary: SpendingSummary, compact = false): string {
  let running = 0;
  const cumulative = summary.monthly.map((row) => ({ ...row, cumulativePence: running += row.amountPence }));
  const max = Math.max(1, ...cumulative.map((row) => row.cumulativePence));
  const left = 12, right = 748, top = 18, bottom = 218;
  const points = cumulative.map((row, index) => ({
    ...row,
    x: left + (index * (right - left)) / 11,
    y: bottom - (row.cumulativePence / max) * (bottom - top),
  }));
  const line = points.map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`).join(" ");
  const area = `${left},${bottom} ${line} ${right},${bottom}`;
  return `<div class="line-chart${compact ? " compact" : ""}">
    ${compact ? "" : `<div class="chart-heading"><span>Cumulative operating expenditure</span><strong>${money(summary.operatingPence)}</strong></div>`}
    <svg viewBox="0 0 760 236" role="img" aria-label="Cumulative operating expenditure from August to July for ${esc(summary.financialYear)}">
      <defs><linearGradient id="spending-area" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#e88452" stop-opacity=".32"/><stop offset="1" stop-color="#5d215e" stop-opacity=".04"/></linearGradient></defs>
      <line class="chart-grid" x1="${left}" y1="${top}" x2="${right}" y2="${top}"/><line class="chart-grid" x1="${left}" y1="118" x2="${right}" y2="118"/><line class="chart-grid" x1="${left}" y1="${bottom}" x2="${right}" y2="${bottom}"/>
      <polygon points="${area}" fill="url(#spending-area)"/>
      <polyline class="spending-line" points="${line}"/>
      ${points.map((point) => `<circle class="spending-point" cx="${point.x.toFixed(1)}" cy="${point.y.toFixed(1)}" r="${compact ? 3.5 : 5}"><title>${esc(point.label)}: ${esc(formatPence(point.cumulativePence))} cumulative</title></circle>`).join("")}
    </svg>
    <div class="line-axis">${summary.monthly.map((row) => `<small>${esc(row.label)}</small>`).join("")}</div>
    ${compact ? "" : `<div class="chart-scale"><span>£0</span><span>${esc(compactMoney(Math.round(max / 2)))}</span><span>${esc(compactMoney(max))}</span></div>`}
  </div>`;
}

function rankedBars(rows: readonly SpendingSlice[], emptyText: string, hrefFor?: (row: SpendingSlice) => string): string {
  if (rows.length === 0) return `<p class="empty">${esc(emptyText)}</p>`;
  const max = Math.max(1, ...rows.map((row) => row.amountPence));
  return `<div class="ranked-bars">${rows.map((row) => {
    const href = hrefFor?.(row);
    const open = href === undefined ? `<div class="rank-row">` : `<a class="rank-row rank-row-link" href="${esc(href)}">`;
    const close = href === undefined ? "</div>" : "</a>";
    return `${open}
    <div class="rank-label"><strong>${esc(row.label)}</strong><span>${money(row.amountPence)}</span></div>
    <div class="rank-track"><span style="width:${Math.max(2, Math.round((row.amountPence / max) * 100))}%"></span></div>
    <small>${row.paymentCount} payment${row.paymentCount === 1 ? "" : "s"}${href === undefined ? "" : " · View transactions →"}</small>
  ${close}`;
  }).join("")}</div>`;
}

function drilldownUrl(financialYear: string, chapterId?: string, category?: string): string {
  const params = new URLSearchParams({ year: financialYear });
  if (chapterId !== undefined) params.set("chapter", chapterId);
  if (category !== undefined) params.set("category", category);
  return `/spending/transactions?${params.toString()}`;
}

export function spendingSnapshot(db: Db): string {
  const financialYear = financialYearOf(new Date().toISOString().slice(0, 10));
  const summary = spendingSummary(db, financialYear);
  return `<div class="section-head"><h2>Spending this financial year</h2><a href="/spending">Explore spending</a></div>
    <div class="spending-snapshot">
      <div><div class="label">Operating expenditure</div><div class="value">${money(summary.operatingPence)}</div><p class="muted">${summary.operatingPaymentCount} payment${summary.operatingPaymentCount === 1 ? "" : "s"}. Charitable funds passed onward are shown separately.</p></div>
      ${spendingLineChart(summary, true)}
    </div>`;
}

function filterForm(ctx: Ctx, selectedYear: string, selectedChapter: string): string {
  const years = availableFinancialYears(ctx.db);
  const chapters = listChapterRecords(ctx.db, { includeClosed: true });
  return `<form method="get" action="/spending" class="filter-bar">
    <div><label for="spending-year">Financial year</label><select id="spending-year" name="year">${years.map((year) => `<option value="${esc(year)}"${year === selectedYear ? " selected" : ""}>${esc(year)}</option>`).join("")}</select></div>
    <div><label for="spending-chapter">View</label><select id="spending-chapter" name="chapter"><option value=""${selectedChapter === "" ? " selected" : ""}>Overall</option>${chapters.map((chapter) => `<option value="${esc(chapter.id)}"${chapter.id === selectedChapter ? " selected" : ""}>${esc(chapter.name)}</option>`).join("")}</select></div>
    <button type="submit">Update view</button>
  </form>`;
}

function passedOnwardSection(summary: SpendingSummary): string {
  if (summary.passedOnwardPence === 0) return "";
  return `<section class="passed-onward">
    <div class="section-head"><h2>Money passed to charities</h2><span class="pill">Shown separately</span></div>
    <p>Restricted donations sent to their intended charities are not a cost of running Raise, so they are excluded from every spending figure and graph above.</p>
    <div class="onward-summary">
      <div><div class="label">Sent onward</div><div class="value">${money(summary.passedOnwardPence)}</div><small>${summary.passedOnwardPaymentCount} bank transfer${summary.passedOnwardPaymentCount === 1 ? "" : "s"}</small></div>
      ${table(["Recipient", "Transfers", "Amount"], summary.passedOnwardByDestination.map((row) => [esc(row.label), String(row.paymentCount), money(row.amountPence)]))}
    </div>
  </section>`;
}

function page(ctx: Ctx): void {
  const years = availableFinancialYears(ctx.db);
  const requestedYear = ctx.query.get("year") ?? years[0] ?? financialYearOf(new Date().toISOString().slice(0, 10));
  const financialYear = years.includes(requestedYear) ? requestedYear : years[0]!;
  const requestedChapter = (ctx.query.get("chapter") ?? "").trim();
  const knownChapter = requestedChapter === "" || listChapterRecords(ctx.db, { includeClosed: true }).some((chapter) => chapter.id === requestedChapter);
  const chapterId = knownChapter && requestedChapter !== "" ? requestedChapter : undefined;
  const summary = spendingSummary(ctx.db, financialYear, chapterId);
  const scope = chapterId === undefined ? "Overall" : chapterNameFromDb(ctx.db, chapterId);
  const categories = summary.byCategory.map((row) => ({ ...row, label: humanCategory(row.label) }));

  ctx.html(layout({
    title: "Spending",
    subtitle: `${scope} · ${financialYear}`,
    nav: TREASURER_NAV,
    active: "/spending",
    body: `${filterForm(ctx, financialYear, chapterId ?? "")}
      <div class="cards spending-kpis">
        <div class="card hero-value"><div class="label">Operating expenditure</div><div class="value">${money(summary.operatingPence)}</div><div class="note">The cost of Raise activity and operations</div></div>
        <div class="card"><div class="label">Operating payments</div><div class="value">${summary.operatingPaymentCount}</div><div class="note">Charitable pass-throughs and internal transfers excluded</div></div>
      </div>
      <h2>Operating expenditure over time</h2>
      <div class="chart-card">${spendingLineChart(summary)}</div>
      ${chapterId === undefined ? `<h2>Operating expenditure by chapter</h2>${rankedBars(summary.byChapter, "No operating expenditure has been recorded for this year.", (row) => drilldownUrl(financialYear, row.key))}` : ""}
      <h2>What Raise operations cost</h2>
      ${rankedBars(categories, "No operating expenditure has been recorded for this view.", (row) => drilldownUrl(financialYear, chapterId, row.key))}
      <details><summary>See operating expenditure by category</summary>${table(["Category", "Payments", "Spent"], categories.map((row) => [esc(row.label), String(row.paymentCount), money(row.amountPence)]))}</details>
      ${passedOnwardSection(summary)}
      <details><summary>Reconcile to cash paid out</summary>${table(["Cash movement", "Amount"], [
        ["Operating expenditure", money(summary.operatingPence)],
        ["Restricted funds passed onward", money(summary.passedOnwardPence)],
        ["Total external cash paid out", money(summary.totalCashOutPence)],
      ])}<p class="muted">Internal transfers between Raise chapters or funds are excluded.</p></details>
      <p class="muted">Figures use posted ledger payments for 1 August–31 July.</p>`,
  }));
}

function transactionsPage(ctx: Ctx): void {
  const years = availableFinancialYears(ctx.db);
  const requestedYear = ctx.query.get("year") ?? years[0] ?? financialYearOf(new Date().toISOString().slice(0, 10));
  const financialYear = years.includes(requestedYear) ? requestedYear : years[0]!;
  const requestedChapter = (ctx.query.get("chapter") ?? "").trim();
  const chapters = listChapterRecords(ctx.db, { includeClosed: true });
  const chapterId = chapters.some((chapter) => chapter.id === requestedChapter) ? requestedChapter : undefined;
  const requestedCategory = (ctx.query.get("category") ?? "").trim();
  const category = requestedCategory === "" || requestedCategory.length > 100 ? undefined : requestedCategory;
  const rows = spendingTransactions(ctx.db, financialYear, {
    ...(chapterId === undefined ? {} : { chapterId }),
    ...(category === undefined ? {} : { category }),
  });
  const totalPence = rows.reduce((sum, row) => sum + row.amountPence, 0);
  const paymentCount = new Set(rows.map((row) => row.bankTransactionId)).size;
  const chapterLabel = chapterId === undefined ? undefined : chapterNameFromDb(ctx.db, chapterId);
  const categoryLabel = category === undefined ? undefined : humanCategory(category);
  const scope = [chapterLabel, categoryLabel].filter((value): value is string => value !== undefined).join(" · ") || "All operating expenditure";
  const backUrl = `/spending?${new URLSearchParams({ year: financialYear, ...(chapterId === undefined ? {} : { chapter: chapterId }) }).toString()}`;
  const list = rows.length === 0
    ? `<p class="empty">No operating transactions were recorded for this view.</p>`
    : `<div class="transaction-list">${rows.map((row) => {
      const context = [
        formatUkDate(row.entryDate),
        chapterId === undefined ? row.chapterName : undefined,
        category === undefined ? humanCategory(row.category) : undefined,
        row.counterparty ?? undefined,
      ].filter((value): value is string => value !== undefined && value !== "");
      return `<div class="transaction-row"><div><strong>${esc(row.description)}</strong><small>${esc(context.join(" · "))}</small>${row.needsReview === 1 ? `<span class="pill bad">Needs review</span>` : ""}</div><div class="transaction-row-actions"><strong>${money(row.amountPence)}</strong><a href="/bank/${row.bankTransactionId}">Bank record</a></div></div>`;
    }).join("")}</div>`;

  ctx.html(layout({
    title: "Transactions",
    subtitle: `${scope} · ${financialYear}`,
    nav: TREASURER_NAV,
    active: "/spending",
    body: `<p><a href="${esc(backUrl)}">← Back to spending</a></p>
      <div class="cards spending-kpis">
        <div class="card hero-value"><div class="label">Operating expenditure</div><div class="value">${money(totalPence)}</div><div class="note">For this selection</div></div>
        <div class="card"><div class="label">Payments</div><div class="value">${paymentCount}</div><div class="note">Restricted pass-throughs excluded</div></div>
      </div>
      <div class="section-head"><h2>Individual transactions</h2><span class="pill">${rows.length} ledger ${rows.length === 1 ? "entry" : "entries"}</span></div>
      ${list}`,
  }));
}

export const spendingRoutes: readonly Route[] = [
  { method: "GET", path: "/spending", access: "treasurer", handle: page },
  { method: "GET", path: "/spending/transactions", access: "treasurer", handle: transactionsPage },
];

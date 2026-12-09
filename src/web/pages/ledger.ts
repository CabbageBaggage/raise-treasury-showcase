import type { Db } from "../../db/index.ts";
import type { Ctx, Route } from "../server.ts";
import { banner, esc, layout, money, table, TREASURER_NAV } from "../html.ts";
import { formatUkDate, formatUkDateTime } from "../../core/dates.ts";
import { formatPence } from "../../core/money.ts";
import { parsePounds } from "../../core/money.ts";
import { CATEGORIES, FUNDS, FUND_LABELS, isFund, type Fund } from "../../domain/funds.ts";
import { getLedgerReviewEntry, listLedgerReviewEvents, resolveLedgerReview, type LedgerReviewEntry } from "../../domain/ledger-review.ts";
import { createInternalTransfer } from "../../domain/internal-transfers.ts";

/**
 * The full transaction list — every ledger entry, filterable by chapter,
 * fund, date range and review flag. Filters are a plain GET form so the page
 * works with no JavaScript and every filtered view is a shareable/bookmarkable
 * URL.
 */

type LedgerRow = {
  readonly id: number;
  readonly entryDate: string;
  readonly chapterId: string;
  readonly chapterName: string;
  readonly fund: string;
  readonly category: string;
  readonly description: string;
  readonly counterparty: string | null;
  readonly amountPence: number;
  readonly bankTransactionId: number | null;
  readonly transferGroup: string | null;
  readonly source: string;
  readonly reviewState: "decision_needed" | "evidence_needed" | "blocked";
  readonly needsReview: number;
  readonly reviewNote: string;
};

type ChapterOption = { readonly id: string; readonly name: string };

function chapterOptions(db: Db): ChapterOption[] {
  return db.prepare(`SELECT id, name FROM chapters ORDER BY name`).all() as unknown as ChapterOption[];
}

type Filters = {
  readonly chapter: string;
  readonly fund: string;
  readonly from: string;
  readonly to: string;
  readonly needsReviewOnly: boolean;
};

function readFilters(query: URLSearchParams): Filters {
  const fund = query.get("fund") ?? "";
  return {
    chapter: query.get("chapter") ?? "",
    fund: isFund(fund) ? fund : "",
    from: query.get("from") ?? "",
    to: query.get("to") ?? "",
    needsReviewOnly: query.get("needs_review") === "1",
  };
}

function queryLedger(db: Db, filters: Filters): LedgerRow[] {
  const clauses: string[] = [];
  const params: string[] = [];

  if (filters.chapter !== "") {
    clauses.push("l.chapter_id = ?");
    params.push(filters.chapter);
  }
  if (filters.fund !== "") {
    clauses.push("l.fund = ?");
    params.push(filters.fund);
  }
  if (filters.from !== "") {
    clauses.push("l.entry_date >= ?");
    params.push(filters.from);
  }
  if (filters.to !== "") {
    clauses.push("l.entry_date <= ?");
    params.push(filters.to);
  }
  if (filters.needsReviewOnly) {
    clauses.push("l.needs_review = 1");
  }

  const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;

  return db
    .prepare(
      `SELECT l.id AS id, l.entry_date AS entryDate, l.chapter_id AS chapterId, c.name AS chapterName,
              l.fund AS fund, l.category AS category, l.description AS description,
              bt.counterparty AS counterparty, l.amount_pence AS amountPence,
              l.bank_transaction_id AS bankTransactionId, l.transfer_group AS transferGroup,
              l.source, l.review_state AS reviewState,
              l.needs_review AS needsReview, l.review_note AS reviewNote
       FROM ledger_entries l
       JOIN chapters c ON c.id = l.chapter_id
       LEFT JOIN bank_transactions bt ON bt.id = l.bank_transaction_id
       ${where}
       ORDER BY l.entry_date DESC, l.id DESC`,
    )
    .all(...params) as unknown as LedgerRow[];
}

function ledgerUrl(filters: Filters, needsReviewOnly: boolean): string {
  const query = new URLSearchParams();
  if (filters.chapter !== "") query.set("chapter", filters.chapter);
  if (filters.fund !== "") query.set("fund", filters.fund);
  if (filters.from !== "") query.set("from", filters.from);
  if (filters.to !== "") query.set("to", filters.to);
  if (needsReviewOnly) query.set("needs_review", "1");
  const suffix = query.toString();
  return suffix === "" ? "/ledger" : `/ledger?${suffix}`;
}

function filterForm(filters: Filters, chapters: readonly ChapterOption[], reviewCount: number): string {
  const chapterOpts = [`<option value="">All chapters</option>`]
    .concat(
      chapters.map(
        (chapter) =>
          `<option value="${esc(chapter.id)}"${chapter.id === filters.chapter ? " selected" : ""}>${esc(chapter.name)}</option>`,
      ),
    )
    .join("");

  const fundOpts = [`<option value="">All funds</option>`]
    .concat(
      FUNDS.map(
        (fund) =>
          `<option value="${esc(fund)}"${fund === filters.fund ? " selected" : ""}>${esc(FUND_LABELS[fund])}</option>`,
      ),
    )
    .join("");

  const hasFieldFilters = filters.chapter !== "" || filters.fund !== "" || filters.from !== "" || filters.to !== "";
  return `<div class="review-tabs" role="navigation" aria-label="Ledger view">
      <a href="${esc(ledgerUrl(filters, false))}"${filters.needsReviewOnly ? "" : ' class="active" aria-current="page"'}>All entries</a>
      <a href="${esc(ledgerUrl(filters, true))}"${filters.needsReviewOnly ? ' class="active" aria-current="page"' : ""}>Review queue <span>${reviewCount}</span></a>
    </div>
    <details class="filter-panel"${hasFieldFilters ? " open" : ""}>
      <summary>Filter by chapter, fund or date${hasFieldFilters ? " · filters applied" : ""}</summary>
      <form method="get" action="/ledger">
        ${filters.needsReviewOnly ? '<input type="hidden" name="needs_review" value="1">' : ""}
        <div class="ledger-filter-grid">
          <label for="chapter">Chapter<select id="chapter" name="chapter">${chapterOpts}</select></label>
          <label for="fund">Fund<select id="fund" name="fund">${fundOpts}</select></label>
          <label for="from">From<input type="date" id="from" name="from" value="${esc(filters.from)}"></label>
          <label for="to">To<input type="date" id="to" name="to" value="${esc(filters.to)}"></label>
        </div>
        <div class="actions"><button type="submit">Apply filters</button><a href="${filters.needsReviewOnly ? "/ledger?needs_review=1" : "/ledger"}">Clear filters</a></div>
      </form>
    </details>`;
}

function ledgerTable(rows: readonly LedgerRow[]): string {
  const total = rows.reduce((sum, row) => sum + row.amountPence, 0);

  const dataRows = rows.map((row) => {
    const descriptionCell =
      row.needsReview === 1
        ? `${esc(row.description)}<br><span class="pill bad">Needs review</span> <small class="muted">${esc(row.reviewNote)}</small>`
        : esc(row.description);

    return [
      esc(formatUkDate(row.entryDate)),
      esc(row.chapterName),
      esc(FUND_LABELS[row.fund as Fund] ?? row.fund),
      esc(row.category),
      descriptionCell,
      esc(row.counterparty ?? ""),
      money(row.amountPence),
      row.needsReview === 1 ? `<a href="/ledger/${row.id}/review">Review</a>` : "",
    ];
  });

  if (rows.length > 0) {
    dataRows.push(["", "", "", "", "<strong>Running total</strong>", "", `<strong>${money(total)}</strong>`, ""]);
  }

  return table(["Date", "Chapter", "Fund", "Category", "Description", "Counterparty", "Amount", ""], dataRows);
}

const REVIEW_GROUPS = [
  { state: "decision_needed", title: "Ready for your decision", note: "The facts are available; confirm the current treatment or make an evidence-backed correction." },
  { state: "evidence_needed", title: "Needs evidence", note: "Find the receipt or original request before choosing a category." },
  { state: "blocked", title: "Blocked by missing data", note: "This stays visible, but it is not a daily action until the named source data is available." },
] as const;

function reviewQueue(rows: readonly LedgerRow[]): string {
  if (rows.length === 0) return `<p class="empty">Nothing is waiting for review.</p>`;
  return REVIEW_GROUPS.map((group) => {
    const groupRows = rows.filter((row) => row.reviewState === group.state);
    if (groupRows.length === 0) return "";
    return `<section class="review-group"><div class="section-head"><h2>${group.title}</h2><span class="pill">${groupRows.length}</span></div><p class="muted">${group.note}</p><div class="review-list">${groupRows.map((row) => `
      <article class="review-card">
        <div class="review-card-heading"><div><small>${esc(formatUkDate(row.entryDate))} · ${esc(row.chapterName)}</small><strong>${esc(row.description)}</strong></div><span>${money(row.amountPence)}</span></div>
        <div class="review-question"><strong>What needs resolving</strong><p>${esc(row.reviewNote)}</p></div>
        <div class="review-meta"><span>${esc(FUND_LABELS[row.fund as Fund] ?? row.fund)}</span><span>${esc(row.category.replaceAll("_", " "))}</span>${row.bankTransactionId === null ? "" : `<a href="/bank/${row.bankTransactionId}">Bank evidence</a>`}</div>
        <a class="button secondary-link" href="/ledger/${row.id}/review">Review this entry</a>
      </article>`).join("")}</div></section>`;
  }).join("");
}

function reviewCount(db: Db): number {
  return (db.prepare("SELECT COUNT(*) AS count FROM ledger_entries WHERE needs_review = 1").get() as { count: number }).count;
}

function ledgerBody(db: Db, query: URLSearchParams): string {
  const filters = readFilters(query);
  const chapters = chapterOptions(db);
  const rows = queryLedger(db, filters);
  const count = reviewCount(db);

  return `${query.get("resolved") === "1" ? banner("ok", `<p><strong>Review saved.</strong> The decision is in the audit trail and the flag has been cleared.</p>`) : ""}
    ${query.get("transferred") === "1" ? banner("ok", `<p><strong>Transfer recorded.</strong> Both sides were posted together and no bank movement was created.</p>`) : ""}
    <div class="actions"><a class="button" href="/ledger/transfer">Move money internally</a></div>
    ${filterForm(filters, chapters, count)}
    ${filters.needsReviewOnly
      ? `<div class="review-intro"><strong>${rows.length} item${rows.length === 1 ? "" : "s"} in this view</strong><span>A review flag does not mean money is unpaid or missing. It marks a classification or evidence decision.</span></div>${reviewQueue(rows)}`
      : `<p class="muted">${rows.length} entr${rows.length === 1 ? "y" : "ies"}, newest first.</p>${ledgerTable(rows)}`}`;
}

function transferPage(ctx: Ctx, error?: string, values: Readonly<Record<string, string>> = {}): void {
  const chapters = chapterOptions(ctx.db);
  const chapterSelect = (name: string, selected: string) => `<select id="${name}" name="${name}" required>${chapters.map((chapter) => `<option value="${esc(chapter.id)}"${chapter.id === selected ? " selected" : ""}>${esc(chapter.name)}</option>`).join("")}</select>`;
  const fundSelect = (name: string, selected: string) => `<select id="${name}" name="${name}" required>${options(FUNDS, selected, FUND_LABELS)}</select>`;
  ctx.html(layout({ title: "Move money internally", subtitle: "Record a chapter allocation, correction or reclassification without a bank transaction.", nav: TREASURER_NAV, active: "/ledger", body: `
    ${error === undefined ? "" : banner("bad", `<p><strong>Nothing moved.</strong> ${esc(error)}</p>`)}
    ${banner("warn", `<p><strong>This changes live balances immediately.</strong> It creates two permanent, balanced ledger entries. It does not send money at the bank.</p>`)}
    <form method="post" action="/ledger/transfer" class="creator-card">
      <div><span class="step-kicker">Balanced internal transfer</span><h2>Where should the money move?</h2><p>Use annual allocation for funding approved in the budget. Use reclassification only to correct which chapter or fund owns existing money.</p></div>
      <div>
        <label for="entryDate">Date</label><input id="entryDate" name="entryDate" type="date" required value="${esc(values["entryDate"] ?? new Date().toISOString().slice(0, 10))}">
        <label for="amount">Amount (£)</label><input id="amount" name="amount" inputmode="decimal" required value="${esc(values["amount"] ?? "")}">
        <div class="ledger-filter-grid">
          <label for="fromChapter">From chapter${chapterSelect("fromChapter", values["fromChapter"] ?? "national")}</label>
          <label for="fromFund">From fund${fundSelect("fromFund", values["fromFund"] ?? "unrestricted")}</label>
          <label for="toChapter">To chapter${chapterSelect("toChapter", values["toChapter"] ?? "durham")}</label>
          <label for="toFund">To fund${fundSelect("toFund", values["toFund"] ?? "chapter_restricted")}</label>
        </div>
        <details><summary>Designated charity details</summary><p class="muted">Required only when either side uses “Designated (other charity)”. Use the exact same beneficiary name as the existing balance.</p><label for="fromDesignatedTo">Source beneficiary</label><input id="fromDesignatedTo" name="fromDesignatedTo" value="${esc(values["fromDesignatedTo"] ?? "")}"><label for="toDesignatedTo">Destination beneficiary</label><input id="toDesignatedTo" name="toDesignatedTo" value="${esc(values["toDesignatedTo"] ?? "")}"></details>
        <label for="category">Reason type</label><select id="category" name="category"><option value="budget_allocation">Annual allocation</option><option value="reclassification"${values["category"] === "reclassification" ? " selected" : ""}>Correction or reclassification</option></select>
        <label for="reason">Decision and evidence</label><textarea id="reason" name="reason" required placeholder="What was approved, by whom, and where is the evidence?">${esc(values["reason"] ?? "")}</textarea>
        <div class="actions"><button type="submit">Record balanced transfer</button><a href="/ledger">Cancel</a></div>
      </div>
    </form>`, }));
}

async function postTransfer(ctx: Ctx): Promise<void> {
  const form = await ctx.form();
  try {
    const fromFund = form["fromFund"] ?? "";
    const toFund = form["toFund"] ?? "";
    const category = form["category"] ?? "";
    if (!isFund(fromFund) || !isFund(toFund)) throw new Error("Choose valid source and destination funds.");
    if (category !== "budget_allocation" && category !== "reclassification") throw new Error("Choose a valid reason type.");
    createInternalTransfer(ctx.db, { entryDate: form["entryDate"] ?? "", amountPence: parsePounds(form["amount"] ?? ""), from: { chapterId: form["fromChapter"] ?? "", fund: fromFund, designatedTo: form["fromDesignatedTo"] ?? "" }, to: { chapterId: form["toChapter"] ?? "", fund: toFund, designatedTo: form["toDesignatedTo"] ?? "" }, category, reason: form["reason"] ?? "", actor: ctx.actor ?? "" });
    ctx.redirect("/ledger?transferred=1");
  } catch (error) { transferPage(ctx, error instanceof Error ? error.message : String(error), form); }
}

function routeId(ctx: Ctx): number | undefined {
  const id = Number(ctx.params["id"]);
  return Number.isInteger(id) && id > 0 ? id : undefined;
}

function options(values: readonly string[], selected: string, labels: Readonly<Record<string, string>> = {}): string {
  return values.map((value) => `<option value="${esc(value)}"${value === selected ? " selected" : ""}>${esc(labels[value] ?? value.replaceAll("_", " "))}</option>`).join("");
}

function reviewHistory(db: Db, entryId: number): string {
  const events = listLedgerReviewEvents(db, entryId);
  if (events.length === 0) return "";
  return `<h2>Decision history</h2><div class="timeline">${events.map((event) => `<div class="timeline-item"><div><strong>${esc(event.action === "confirmed" ? "Confirmed" : "Reclassified")}</strong><small>${esc(formatUkDateTime(event.occurredAt))} · ${esc(event.actor)}</small></div><p>${esc(event.decisionNote)}</p><span class="pill ok">Saved</span></div>`).join("")}</div>`;
}

function reviewStateBanner(entry: LedgerReviewEntry): string {
  if (!entry.needsReview) return "";
  if (entry.reviewState === "blocked") return banner("warn", `<p><strong>Blocked by source data.</strong> Leave this open until the data named below is available; it is not a daily action.</p>`);
  if (entry.reviewState === "evidence_needed") return banner("warn", `<p><strong>Find the source evidence first.</strong> Do not guess a category from the bank reference alone.</p>`);
  return "";
}

function reviewEntryPage(ctx: Ctx, id: number, error?: string, values: Readonly<Record<string, string>> = {}): void {
  const entry = getLedgerReviewEntry(ctx.db, id);
  if (entry === undefined) {
    ctx.html(layout({ title: "Ledger entry not found", nav: TREASURER_NAV, active: "/ledger", body: `<p class="empty">No such ledger entry.</p>` }), 404);
    return;
  }
  const chapter = values["chapterId"] ?? entry.chapterId;
  const fund = values["fund"] ?? entry.fund;
  const category = values["category"] ?? entry.category;
  const description = values["description"] ?? entry.description;
  const designatedTo = values["designatedTo"] ?? entry.designatedTo ?? "";
  const chapters = chapterOptions(ctx.db);
  const editableClassification = entry.kind === "external";
  const form = entry.needsReview ? `<form method="post" action="/ledger/${entry.id}/review">
      ${editableClassification ? `<details class="classification-editor"><summary>Change the classification</summary><p class="muted">Use this only when the evidence shows the current chapter, fund or category is wrong. The amount and bank link cannot be changed.</p>
        <div class="ledger-filter-grid">
          <label for="chapterId">Chapter<select id="chapterId" name="chapterId">${chapters.map((item) => `<option value="${esc(item.id)}"${item.id === chapter ? " selected" : ""}>${esc(item.name)}</option>`).join("")}</select></label>
          <label for="fund">Fund<select id="fund" name="fund">${options(FUNDS, fund, FUND_LABELS)}</select></label>
          <label for="category">Category<select id="category" name="category">${options(CATEGORIES, category)}</select></label>
          <label for="designatedTo">Beneficiary (Designated only)<input id="designatedTo" name="designatedTo" value="${esc(designatedTo)}"></label>
        </div>
        <label for="description">Ledger description</label><input id="description" name="description" value="${esc(description)}" required>
      </details>` : `<input type="hidden" name="chapterId" value="${esc(entry.chapterId)}"><input type="hidden" name="fund" value="${esc(entry.fund)}"><input type="hidden" name="category" value="${esc(entry.category)}"><input type="hidden" name="designatedTo" value="${esc(entry.designatedTo ?? "")}"><input type="hidden" name="description" value="${esc(entry.description)}"><p class="muted">This is a balanced internal entry. Confirm the current treatment here; a different destination must be recorded as a separate balanced correction.</p>`}
      <label for="decisionNote">Evidence or decision used</label>
      <textarea id="decisionNote" name="decisionNote" required placeholder="What did you check, and why is this treatment correct?">${esc(values["decisionNote"] ?? "")}</textarea>
      <div class="actions"><button type="submit">Save decision and clear flag</button><a href="/ledger?needs_review=1">Keep open for now</a></div>
    </form>` : banner("ok", `<p><strong>This flag has been cleared.</strong> The saved decision is shown below.</p>`);

  ctx.html(layout({
    title: "Review ledger entry",
    subtitle: `${formatUkDate(entry.entryDate)} · ${entry.chapterName} · ${formatPence(entry.amountPence)}`,
    nav: TREASURER_NAV,
    active: "/ledger",
    body: `${error === undefined ? "" : banner("bad", `<p><strong>Nothing was changed.</strong> ${esc(error)}</p>`)}${reviewStateBanner(entry)}
      <div class="review-question"><strong>What needs resolving</strong><p>${esc(entry.reviewNote || "This review has already been completed.")}</p></div>
      <div class="cards">
        <div class="card"><div class="label">Description</div><div>${esc(entry.description)}</div></div>
        <div class="card"><div class="label">Classification</div><div>${esc(entry.chapterName)} · ${esc(FUND_LABELS[entry.fund])} · ${esc(entry.category.replaceAll("_", " "))}</div></div>
        <div class="card"><div class="label">Source</div><div>${esc(entry.source)}</div></div>
        <div class="card"><div class="label">Evidence link</div><div>${entry.bankTransactionId === undefined ? entry.transferGroup === undefined ? "No linked bank row" : esc(entry.transferGroup) : `<a href="/bank/${entry.bankTransactionId}">Open bank transaction</a>`}</div></div>
      </div>${form}${reviewHistory(ctx.db, entry.id)}<p><a href="/ledger?needs_review=1">&larr; Back to review queue</a></p>`,
  }));
}

async function postReview(ctx: Ctx): Promise<void> {
  const id = routeId(ctx);
  if (id === undefined) {
    ctx.html(layout({ title: "Ledger entry not found", nav: TREASURER_NAV, active: "/ledger", body: `<p class="empty">No such ledger entry.</p>` }), 404);
    return;
  }
  const form = await ctx.form();
  try {
    resolveLedgerReview(ctx.db, {
      ledgerEntryId: id,
      actor: ctx.actor ?? "",
      decisionNote: form["decisionNote"] ?? "",
      chapterId: form["chapterId"] ?? "",
      fund: form["fund"] ?? "",
      category: form["category"] ?? "",
      description: form["description"] ?? "",
      designatedTo: form["designatedTo"] ?? "",
    });
    ctx.redirect("/ledger?needs_review=1&resolved=1");
  } catch (error) {
    reviewEntryPage(ctx, id, error instanceof Error ? error.message : String(error), form);
  }
}

export const ledgerRoutes: readonly Route[] = [
  { method: "GET", path: "/ledger/transfer", access: "treasurer", handle(ctx) { transferPage(ctx); } },
  { method: "POST", path: "/ledger/transfer", access: "treasurer", handle: postTransfer },
  {
    method: "GET",
    path: "/ledger",
    access: "treasurer",
    handle(ctx) {
      ctx.html(
        layout({
          title: "Ledger",
          nav: TREASURER_NAV,
          active: "/ledger",
          body: ledgerBody(ctx.db, ctx.query),
        }),
      );
    },
  },
  { method: "GET", path: "/ledger/:id/review", access: "treasurer", handle(ctx) { const id = routeId(ctx); if (id === undefined) { ctx.html(layout({ title: "Ledger entry not found", nav: TREASURER_NAV, active: "/ledger", body: `<p class="empty">No such ledger entry.</p>` }), 404); return; } reviewEntryPage(ctx, id); } },
  { method: "POST", path: "/ledger/:id/review", access: "treasurer", handle: postReview },
];

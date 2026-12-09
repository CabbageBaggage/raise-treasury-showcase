import { transact } from '../../db/index.ts';
import type { Route, Ctx } from "../server.ts";
import { historicalFundBalances } from '../../domain/historical-balances.ts';
import { renderBudgetPlan, publishBudgetPlan, saveBudgetWorkspace, requirePublishedWorkspace, budgetWorkspace, planRevision, revertBudgetWorkspace } from "./budget-plan.ts";
import { buildBudgetWorkbook } from "../../reports/budget-workbook.ts";
import { banner, esc, layout, money, table, TREASURER_NAV } from "../html.ts";
import { parsePounds } from "../../core/money.ts";
import { financialYearOf, financialYearStart, formatUkDate } from "../../core/dates.ts";
import { chapterNameFromDb, listChapterRecords } from "../../domain/chapters.ts";
import { chapterBalances } from "../../domain/balances.ts";
import {
  getBudget,
  listBudgets,
  createBudget,
  addLine,
  updateLine,
  deleteLine,
  deleteBudget,
  recordTrusteeApproval,
  budgetNarrative,
  saveBudgetNarrative,
  budgetVsActual,
  reservesPosition,
  seedBudgetFromLegacy,
  unassignedBudgetExpenditure,
  assignBudgetLine,
  createBudgetFromTemplate,
  setChapterAllocations,
  budgetPlanByScope,
  listBudgetEvents,
  type BudgetLineKind,
  type BudgetWithLines,
} from "../../domain/budget.ts";

/**
 * The annual budget page: budget-vs-actual for a financial year, plus the
 * reserves-policy position. See src/domain/budget.ts for why every actual
 * figure here is computed fresh on each request rather than stored.
 */

const LINE_KINDS: readonly BudgetLineKind[] = ["income", "cost", "allocation", "carry_forward"];

function currentFinancialYear(): string {
  return financialYearOf(new Date().toISOString().slice(0, 10));
}

/** Financial years contain a "/", so path segments must encode it as %2F. */
function yearPath(financialYear: string): string {
  return `/budget/${encodeURIComponent(financialYear)}`;
}

/** Plain decimal pence-to-pounds for editing, e.g. -1234 -> "-12.34" (no £, no commas). */
function poundsInputValue(pence: number): string {
  const negative = pence < 0;
  const abs = Math.abs(pence);
  const pounds = Math.trunc(abs / 100);
  const remainder = String(abs % 100).padStart(2, "0");
  return `${negative ? "-" : ""}${pounds}.${remainder}`;
}

// -------------------------------------------------------------- rendering

function reservesSection(ctx: Ctx): string {
  const position = reservesPosition(ctx.db);
  const statusPill = (ok: boolean): string => `<span class="pill ${ok ? "ok" : "bad"}">${ok ? "Met" : "Below"}</span>`;


  return `
    <h2>Reserves position</h2>
    <div class="cards">
      <div class="card">
        <div class="label">Current unrestricted</div>
        <div class="value">${money(position.currentUnrestrictedPence)}</div>
      </div>
      <div class="card">
        <div class="label">Target in force</div>
        <div class="value">${money(position.targetPence)}</div>
        <div class="note">${statusPill(position.aboveTarget)}</div>
      </div>
      <div class="card">
        <div class="label">Minimum in force</div>
        <div class="value">${money(position.minimumPence)}</div>
        <div class="note">${statusPill(position.aboveMinimum)}</div>
      </div>
    </div>
    ${table(
      ["Basis", "Target", "Minimum"],
      [
        ...position.components.map((component) => [esc(component.label), money(component.targetPence), money(component.minimumPence)]),
        [
          "<strong>Component sum</strong>",
          `<strong>${money(position.componentTargetTotalPence)}</strong>`,
          `<strong>${money(position.componentMinimumTotalPence)}</strong>`,
        ],
        [
          "<strong>Stated total</strong>",
          `<strong>${money(position.statedTargetPence)}</strong>`,
          `<strong>${money(position.statedMinimumPence)}</strong>`,
        ],
      ],
    )}
  `;
}

function budgetVsActualSection(ctx: Ctx, budget: BudgetWithLines): string {
  const rows = budgetVsActual(ctx.db, budget.financialYear);
  const costs = rows.filter((row) => row.kind === "cost");
  const income = rows.filter((row) => row.kind === "income");
  const visibleCosts = costs.filter((row) => Math.abs(row.budgetedPence) > 0 || Math.abs(row.actualPence) > 0);
  const potCards = visibleCosts.map((row) => {
    const allocated = Math.abs(row.budgetedPence);
    const spent = Math.abs(row.actualPence);
    const scope = row.chapterId === undefined ? "National" : chapterNameFromDb(ctx.db, row.chapterId);
    if (allocated === 0) {
      return `<div class="card"><div class="status-line"><strong>${esc(row.description || row.category)}</strong><span class="pill warn">Not budgeted</span></div><p>${esc(scope)}</p><div class="status-line"><span><small>Spent</small><br>${money(spent)}</span><span><small>Plan</small><br>Not budgeted</span></div><p class="muted">Actual cost recorded; no amount was set in the original budget.</p></div>`;
    }
    const remaining = allocated - spent;
    const percent = spent / allocated * 100;
    const label = percent >= 100
      ? `<span class="pill bad">Over budget</span>`
      : percent >= 80
        ? `<span class="pill warn">Nearly used</span>`
        : "";
    return `<div class="card"><div class="status-line"><strong>${esc(row.description || row.category)}</strong>${label}</div><p>${esc(scope)}</p><div class="progress" role="progressbar" aria-valuenow="${Math.round(percent)}" aria-valuemin="0" aria-valuemax="100"><span style="width:${Math.min(100, Math.max(0, percent))}%"></span></div><div class="status-line"><span><small>Spent</small><br>${money(spent)}</span><span><small>Remaining</small><br>${money(remaining)}</span></div><p class="muted">${Math.round(percent)}% of ${money(allocated)} used</p></div>`;
  }).join("");
  const incomeRows=income.filter(row=>Math.abs(row.budgetedPence)>0||Math.abs(row.actualPence)>0).map(row=>[esc(row.description||row.category),money(Math.max(0,row.actualPence)),money(Math.abs(row.budgetedPence))]);
  const unassigned=unassignedBudgetExpenditure(ctx.db,budget.financialYear);
  const unassignedSection = unassigned.length === 0 ? "" : budget.status === "draft" || budget.status === "approved" ? `<h2>Unassigned expenditure</h2><p class="muted">Choose a pot before relying on its progress figure. Nothing has been guessed.</p>${table(
    ["Date","Description","Amount","Assign pot"],
    unassigned.map(item=>{const options=costs.filter(row=>(row.chapterId??"national")===item.chapterId).map(row=>`<option value="${row.lineId}">${esc(row.description||row.category)}</option>`).join("");return[esc(formatUkDate(item.entryDate)),esc(item.description),money(Math.abs(item.amountPence)),options===""?`<span class="muted">Create a ${esc(chapterNameFromDb(ctx.db,item.chapterId))} pot first</span>`:`<form method="post" action="/budget/assign"><input type="hidden" name="financialYear" value="${esc(budget.financialYear)}"><input type="hidden" name="ledgerEntryId" value="${item.id}"><select name="budgetLineId">${options}</select><button type="submit" class="secondary">Assign</button></form>`]}),
  )}` : `<details><summary>${unassigned.length} historical expenses were not linked to a budget pot</summary><p class="muted">Past actuals include only exact, evidence-backed pot matches. The app has not guessed how to distribute older expenditure.</p></details>`;
  return `<h2>Budget pots</h2>${visibleCosts.length===0?`<p class="empty">No spending pots have been set up yet.</p>`:`<div class="cards">${potCards}</div>`}
    <h2>Income</h2>${table(["Target","Raised","Goal"],incomeRows)}
    ${unassignedSection}`;
}

function chapterFundingSection(ctx: Ctx, budget: BudgetWithLines): string {
  const chapters = listChapterRecords(ctx.db, { includeClosed: true }).filter((chapter) => !chapter.isNational);
  const rows = chapters.map((chapter) => {
    const savedOpening = budget.lines.filter((line) => line.chapterId === chapter.id && line.kind === "carry_forward").reduce((sum, line) => sum + line.amountPence, 0);
    const opening = savedOpening !== 0 || budget.financialYear === '2025/26' ? savedOpening : historicalFundBalances(ctx.db,financialYearStart(budget.financialYear)).filter(row=>row.chapterId===chapter.id&&(row.fund==='unrestricted'||row.fund==='chapter_restricted')).reduce((sum,row)=>sum+row.amount,0);
    const newFunding = budget.lines.filter((line) => line.chapterId === chapter.id && line.kind === "allocation").reduce((sum, line) => sum + line.amountPence, 0);
    return { chapter, opening, newFunding, total: opening + newFunding };
  });
  const surplus = budget.lines.filter((line) => line.kind === "allocation" && line.category === "surplus_fund").reduce((sum, line) => sum + line.amountPence, 0);
  const heading = budget.status === "draft" ? "Draft funding plan" : "Funding agreed";
  return `<h2>${heading}</h2><p class="muted">The opening position is money already held for each chapter. New national funding is the additional annual decision. The surplus fund is spending authority reserved for useful ad hoc opportunities during this year.</p>${table(
    ["Chapter", "Opening position", "New national funding", "Available plan"],
    rows.map((row) => [esc(row.chapter.name), money(row.opening), money(row.newFunding), `<strong>${money(row.total)}</strong>`]),
  )}${surplus === 0 ? "" : `<div class="card"><div class="label">Surplus fund</div><div class="value">${money(surplus)}</div><p class="muted">Available for approved ad hoc opportunities in ${esc(budget.financialYear)}. Unused authority lapses at year end; it is not automatically copied forward.</p></div>`}`;
}

function nationalPlanSection(ctx: Ctx, budget: BudgetWithLines): string {
  const nationalCosts = budget.lines.filter((line) => line.kind === "cost" && (!line.chapterId || line.chapterId === "national"));
  const surplus = budget.lines.filter((line) => line.kind === "allocation" && line.category === "surplus_fund" && (!line.chapterId || line.chapterId === "national"));
  const amount = surplus.reduce((sum, line) => sum + Math.abs(line.amountPence), 0);
  const editable = budget.status === "draft" && ctx.role !== "president";
  const costRows = nationalCosts.map((line) => {
    if (!editable) return [esc(line.description || line.category), money(Math.abs(line.amountPence))];
    const formId = `national-cost-${line.id}`;
    return [
      `<form id="${formId}" method="post" action="/budget/line"><input type="hidden" name="financialYear" value="${esc(budget.financialYear)}"><input type="hidden" name="lineId" value="${line.id}"><input type="hidden" name="chapterId" value="national"><input type="hidden" name="category" value="${esc(line.category)}"><input type="hidden" name="action" value="update"></form><input form="${formId}" name="description" aria-label="Description for ${esc(line.category)}" value="${esc(line.description || line.category)}"><span class="print-only">${esc(line.description || line.category)}</span>`,
      `<input form="${formId}" name="amount" aria-label="${esc(line.description || line.category)} planned amount in pounds" inputmode="decimal" value="${esc(poundsInputValue(line.amountPence))}" required style="width:7rem"><span class="print-only">${money(Math.abs(line.amountPence))}</span>`,
      `<button form="${formId}" type="submit">Save national cost</button>`,
    ];
  });
  return `<section class="budget-national"><h2>National spending plan</h2><p class="muted">These are spending limits for this year. A zero amount is a decision to set no authority; it is not an estimate of cash already spent.</p>
    ${table(editable ? ["Cost", "Planned (£)", ""] : ["Cost", "Planned"], costRows)}
    <h3>Discretionary opportunities</h3><p class="muted">An annual amount for ad hoc activity, subject to normal spending approval. Any unused authority lapses at year end.</p>
    ${budget.status === "draft" && ctx.role !== "president" ? `<form method="post" action="/budget/surplus"><input type="hidden" name="financialYear" value="${esc(budget.financialYear)}"><label for="surplus-amount">Amount (£)</label><input id="surplus-amount" name="amount" inputmode="decimal" value="${esc(poundsInputValue(amount))}" required><div class="actions"><button type="submit">Save discretionary amount</button></div></form>` : `<p><strong>${money(amount)}</strong></p>`}
  </section>`;
}

function lineEditorSection(ctx: Ctx, budget: BudgetWithLines): string {
  const chapters = listChapterRecords(ctx.db, { includeClosed: true }).filter((chapter) => !chapter.isNational);
  const chapterSelect = (selected?: string): string => `<option value=""${selected === undefined || selected === "national" ? " selected" : ""}>National</option>` + chapters.map((chapter) => `<option value="${esc(chapter.id)}"${selected === chapter.id ? " selected" : ""}>${esc(chapter.name)}</option>`).join("");
  const editRows = budget.lines.map((line) => {
    const formId = `line-${line.id}`;
    return [
      `<form id="${formId}" method="post" action="/budget/line">` +
        `<input type="hidden" name="financialYear" value="${esc(budget.financialYear)}">` +
        `<input type="hidden" name="lineId" value="${line.id}">` +
        `</form>` +
        `<select form="${formId}" name="chapterId" aria-label="Area for ${esc(line.category)}">${chapterSelect(line.chapterId)}</select>`,
      `<input form="${formId}" name="category" value="${esc(line.category)}" required style="width:11rem">`,
      esc(line.kind),
      `<input form="${formId}" name="amount" value="${esc(poundsInputValue(line.amountPence))}" style="width:7rem">`,
      `<input form="${formId}" name="description" value="${esc(line.description)}" style="width:18rem">`,
      `<button form="${formId}" type="submit" name="action" value="update">Update item</button> ` +
        `<button form="${formId}" type="submit" name="action" value="delete" class="secondary">Delete</button>`,
    ];
  });

  const chapterOptions = chapterSelect();
  const kindOptions = LINE_KINDS.map((kind) => `<option value="${esc(kind)}">${esc(kind)}</option>`).join("");

  return `
    <h2>Lines</h2>
    ${table(["Chapter", "Category", "Kind", "Amount", "Description", ""], editRows)}

    <h3>Add a line</h3>
    <form method="post" action="/budget/line">
      <input type="hidden" name="financialYear" value="${esc(budget.financialYear)}">
      <input type="hidden" name="action" value="add">
      <label>Chapter</label>
      <select name="chapterId">${chapterOptions}</select>
      <label>Category</label>
      <input name="category" required placeholder="e.g. technology">
      <label>Kind</label>
      <select name="kind">${kindOptions}</select>
      <label>Amount (£)</label>
      <input name="amount" required placeholder="e.g. 200.00">
      <label>Description</label>
      <input name="description">
      <div class="actions"><button type="submit">Add line</button></div>
    </form>
  `;
}

function narrativeSection(ctx: Ctx, budget: BudgetWithLines): string {
  const note = budgetNarrative(budget);
  const fields: Array<[keyof typeof note, string]> = [
    ["priorities", "Priorities and planned activity"], ["assumptions", "Income and cost assumptions"],
    ["risks", "Risks and decisions still needed"], ["treasurerNote", "Treasurer's note"],
  ];
  return `<section class="budget-narrative"><h2>Context for trustees</h2><p class="muted">Set out why the plan looks this way and what remains uncertain.</p>` +
    (budget.status === "draft" && ctx.role !== "president" ? `<form method="post" action="/budget/narrative"><input type="hidden" name="financialYear" value="${esc(budget.financialYear)}">${fields.map(([key, label]) => `<label for="note-${key}">${esc(label)}</label><textarea id="note-${key}" name="${key}" rows="3" maxlength="4000">${esc(note[key])}</textarea><p class="print-only">${esc(note[key] || "Not recorded")}</p>`).join("")}<div class="actions"><button type="submit">Save budget context</button></div></form>` :
      fields.map(([key, label]) => `<h3>${esc(label)}</h3><p>${esc(note[key] || "Not recorded")}</p>`).join("")) + `</section>`;
}

function approveSection(ctx: Ctx, budget: BudgetWithLines): string {
  if (budget.status !== "draft") {
    const who = budget.approvedBy !== "" ? ` by ${esc(budget.approvedBy)}` : "";
    const when = budget.approvedOn !== undefined ? ` on ${esc(formatUkDate(budget.approvedOn))}` : "";
    const approval = listBudgetEvents(ctx.db, budget.id).find((event) => event.kind === "approved");
    return `<p><span class="pill ${budget.status === "approved" ? "ok" : ""}">${esc(budget.status)}</span> Recorded${who}${when}</p>${approval === undefined ? "" : `<p>${esc(approval.detail)}</p>`}`;
  }
  if (ctx.role !== "treasurer" && ctx.role !== "president") return `<p class="muted">Only the Treasurer or President may record the trustees' decision.</p>`;
  return `
    <p class="muted">Record the trustees' decision once it has been made. This does not invite trustees to the site or claim that an officer can approve on their behalf.</p>
    <form method="post" action="/budget/approve">
      <input type="hidden" name="financialYear" value="${esc(budget.financialYear)}">
      <label for="trustee-date">Trustee decision date</label><input id="trustee-date" type="date" name="decisionDate" required>
      <label for="trustee-evidence">Minutes, resolution or evidence reference</label><input id="trustee-evidence" name="evidence" required minlength="5" maxlength="1000" placeholder="e.g. Board minutes, item 4, 12 October 2026">
      <div class="actions"><button type="submit">Record trustee approval and lock budget</button></div>
    </form>
  `;
}

function yearNav(ctx: Ctx, activeYear: string): string {
  const budgets = listBudgets(ctx.db);
  const statusByYear = new Map(budgets.map((budget) => [budget.financialYear, budget.status]));
  const years = budgets.map((budget) => budget.financialYear);
  if (!years.includes(activeYear)) years.push(activeYear);
  const current = currentFinancialYear();
  if (!years.includes(current)) years.push(current);
  years.sort().reverse();
  return `<div class="budget-year-nav" aria-label="Budget years">${years
    .map((year) => `<a href="${yearPath(year)}"${year === activeYear ? ' class="active" aria-current="page"' : ""}><strong>${esc(year)}</strong><small>${esc(statusByYear.get(year) ?? "Not started")}</small></a>`)
    .join("")}<a href="/budget/create" class="create"><strong>New budget</strong><small>Guided setup →</small></a></div>`;
}

function budgetHistorySection(ctx: Ctx, budget: BudgetWithLines): string {
  const events = listBudgetEvents(ctx.db, budget.id);
  if (events.length === 0) return "";
  const labels: Readonly<Record<string, string>> = {
    created: "Draft created",
    approved: "Approved",
    historical_import: "Imported",
    auto_closed: "Closed automatically",
    decision: "Budget decision",
  };
  return `<h2>Budget history</h2><div class="timeline">${events.map((event) => `
    <div class="timeline-item">
      <div><strong>${esc(labels[event.kind] ?? event.kind)}</strong><small>${esc(formatUkDate(event.occurredAt))} · ${esc(event.actor)}</small></div>
      <p>${esc(event.detail)}</p>
      ${event.amountPence === undefined ? "" : `<span class="pill">${money(event.amountPence)}</span>`}
    </div>`).join("")}</div>`;
}

function chapterPlanningSection(ctx: Ctx, budget: BudgetWithLines): string {
  const editable = budget.status === "draft" && ctx.role !== "president";
  const chapters = listChapterRecords(ctx.db, { includeClosed: false }).filter((chapter) => !chapter.isNational);
  const start = financialYearStart(budget.financialYear);
  const openingRows = ctx.db.prepare(`SELECT chapter_id AS chapterId, CAST(COALESCE(SUM(amount_pence),0) AS INTEGER) AS balance
    FROM ledger_entries WHERE entry_date < ? AND fund IN ('unrestricted','chapter_restricted') GROUP BY chapter_id`).all(start) as unknown as Array<{ chapterId: string; balance: number }>;
  const openings = new Map(openingRows.map((row) => [row.chapterId, row.balance]));
  const nationalOpening = (ctx.db.prepare(`SELECT CAST(COALESCE(SUM(amount_pence),0) AS INTEGER) AS balance FROM ledger_entries
    WHERE chapter_id='national' AND fund='unrestricted' AND entry_date < ?`).get(start) as { balance: number }).balance;
  const balances = new Map<string, number>();
  for (const row of chapterBalances(ctx.db)) {
    if (row.fund === "unrestricted" || row.fund === "chapter_restricted") {
      balances.set(row.chapterId, (balances.get(row.chapterId) ?? 0) + row.balancePence);
    }
  }
  const previousStart = `${Number(budget.financialYear.slice(0, 4)) - 1}-08-01`;
  const previousEnd = `${budget.financialYear.slice(0, 4)}-07-31`;
  const spentRows = ctx.db.prepare(
    `SELECT chapter_id AS chapterId, CAST(ABS(COALESCE(SUM(amount_pence), 0)) AS INTEGER) AS spentPence
       FROM ledger_entries WHERE amount_pence < 0 AND kind = 'external'
        AND fund IN ('unrestricted', 'chapter_restricted') AND entry_date >= ? AND entry_date <= ?
       GROUP BY chapter_id`,
  ).all(previousStart, previousEnd) as unknown as Array<{ chapterId: string; spentPence: number }>;
  const spent = new Map(spentRows.map((row) => [row.chapterId, row.spentPence]));
  const allocations = new Map(budget.lines.filter((line) => line.kind === "allocation" && line.category === "chapter_funding").map((line) => [line.chapterId, line.amountPence]));
  const nationalUnrestricted = chapterBalances(ctx.db)
    .filter((row) => row.chapterId === "national" && row.fund === "unrestricted")
    .reduce((sum, row) => sum + row.balancePence, 0);
  const planByScope = budgetPlanByScope(budget);
  const national = planByScope.find((row) => row.chapterId === "national");
  const chapterFunding = budget.lines.filter((line) => line.kind === "allocation" && line.category === "chapter_funding" && line.chapterId !== undefined).reduce((sum, line) => sum + Math.abs(line.amountPence), 0);
  const unassignedSponsors = budget.lines.filter((line) => line.kind === "income" && line.category === "sponsorship_income" && (!line.chapterId || line.chapterId === "national")).reduce((sum, line) => sum + Math.abs(line.amountPence), 0);
  const nationalOtherIncome = national?.expectedIncomePence ?? 0;
  const nationalAfter = nationalOpening - (national?.plannedCostsPence ?? 0) - (national?.plannedAllocationsPence ?? 0) - chapterFunding + nationalOtherIncome;
  const chapterForecasts = chapters.map((chapter) => {
    const scope = planByScope.find((row) => row.chapterId === chapter.id);
    const funding = allocations.get(chapter.id) ?? 0;
    const sponsors = budget.lines.filter((line) => line.chapterId === chapter.id && line.kind === "income" && line.category === "sponsorship_income").reduce((sum, line) => sum + Math.abs(line.amountPence), 0);
    const forecast = budget.lines.find((line) => line.chapterId === chapter.id && line.kind === "cost" && line.category === "chapter_spending");
    return { chapter, scope, funding, sponsors, forecast, after: (openings.get(chapter.id) ?? 0) + funding - (scope?.plannedCostsPence ?? 0) - ((scope?.plannedAllocationsPence ?? 0) - funding) + (scope?.expectedIncomePence ?? 0) };
  });
  const chapterOpening = chapters.reduce((sum, chapter) => sum + (openings.get(chapter.id) ?? 0), 0);
  const chapterAfter = chapterForecasts.reduce((sum, row) => sum + row.after, 0);
  return `<section class="planning-workspace">
    <div class="section-head"><div><span class="step-kicker">Annual planning workspace</span><h2>Decide chapter funding</h2></div><a href="/spending?year=${encodeURIComponent(`${Number(budget.financialYear.slice(0, 4)) - 1}/${budget.financialYear.slice(2, 4)}`)}">Explore last year&rsquo;s spending &rarr;</a></div>
    <p class="muted">Live balances come from the ledger. The annual forecast starts with cash held on 1 August, then applies the full-year plan. It is a scenario, not money moved or income received.</p>
    ${unassignedSponsors === 0 ? "" : banner("warn", `<p><strong>${money(unassignedSponsors)} expected sponsorship needs a chapter.</strong> Sponsor contributions are always chapter restricted. Assign this line to the relevant chapter, or split it into chapter lines. Until then, it is excluded from every closing forecast. <a href="#budget-lines">Edit the sponsor line</a>.</p>`)}
    <div class="cards planning-summary"><div class="card"><div class="label">National unrestricted now</div><div class="value">${money(nationalUnrestricted)}</div></div><div class="card"><div class="label">National projected at year end</div><div class="value">${money(nationalAfter)}</div><div class="note">Opening cash less national costs, discretionary authority and chapter funding, plus national income.</div></div><div class="card"><div class="label">Chapters projected at year end</div><div class="value">${money(chapterAfter)}</div></div></div>
    <h3>Cash across Raise</h3>${table(["Operating funds", "Opening on 1 August", "Projected at year end"], [["National unrestricted",money(nationalOpening),money(nationalAfter)],["Chapters (restricted and unrestricted)",money(chapterOpening),money(chapterAfter)],["<strong>Total operating funds</strong>",`<strong>${money(nationalOpening + chapterOpening)}</strong>`,`<strong>${money(nationalAfter + chapterAfter)}</strong>`]])}
    <p class="muted">Internal chapter funding reduces National and increases chapters; it cancels out in the Raise total. Other designated funds or liabilities are outside this operating forecast.</p>
    <h3>Plan by area</h3><p class="muted">Chapter funding appears as authority in this breakdown. The closing forecast treats it as a transfer from National to chapters.</p>${table(["Area", "Spending pots", "Funding/other authority", "Expected income", "Net plan"], planByScope.map((row) => [esc(chapterNameFromDb(ctx.db,row.chapterId)),money(row.plannedCostsPence),money(row.plannedAllocationsPence),money(row.expectedIncomePence),money(row.netPlannedExpenditurePence)]))}
    <h3>Chapter funding decisions</h3>
    ${editable ? `<form method="post" action="/budget/allocations">` : ""}
      <input type="hidden" name="financialYear" value="${esc(budget.financialYear)}">
      ${table(["Chapter", "Money available now", "Spent last year", `Fund in ${budget.financialYear}`], chapters.map((chapter) => [
        `<strong>${esc(chapter.name)}</strong><br><small>${esc(chapter.status)}</small>`,
        money(balances.get(chapter.id) ?? 0),
        money(spent.get(chapter.id) ?? 0),
        editable ? `<label class="sr-only" for="allocation-${esc(chapter.id)}">${esc(chapter.name)} allocation (£)</label><input id="allocation-${esc(chapter.id)}" name="allocation.${esc(chapter.id)}" inputmode="decimal" value="${esc(poundsInputValue(allocations.get(chapter.id) ?? 0))}" aria-label="${esc(chapter.name)} allocation in pounds">` : money(allocations.get(chapter.id) ?? 0),
      ]))}
      ${editable ? `<div class="actions"><button type="submit">Save chapter funding plan</button><a class="button secondary-link" href="/ledger/transfer">Record an approved transfer</a></div></form>` : ""}
    <h3>Chapter spending forecasts</h3><p class="muted">Start with last year's spend, then enter a realistic amount for this year. Zero means no spending is planned; it does not mean the chapter has no cash.</p>
    ${editable ? `<form method="post" action="/budget/chapter-forecast"><input type="hidden" name="financialYear" value="${esc(budget.financialYear)}">` : ""}
      ${table(["Chapter", "Opening", "Spent last year", "New funding", "Sponsor income", "Planned spending", "Year end"], chapterForecasts.map((row) => [esc(row.chapter.name),money(openings.get(row.chapter.id) ?? 0),money(spent.get(row.chapter.id) ?? 0),money(row.funding),money(row.sponsors),editable ? `<input name="forecast.${esc(row.chapter.id)}" inputmode="decimal" aria-label="${esc(row.chapter.name)} planned spending in pounds" value="${esc(poundsInputValue(Math.abs(row.forecast?.amountPence ?? 0)))}">` : money(Math.abs(row.forecast?.amountPence ?? 0)),money(row.after)]))}
      ${editable ? `<div class="actions"><button type="submit">Save chapter spending plan</button></div></form>` : ""}
  </section>`;
}

function renderBudgetCreator(ctx: Ctx, message?: { readonly kind: "ok" | "bad"; readonly text: string }): void {
  const targetYear = currentFinancialYear();
  const sourceOptions = listBudgets(ctx.db)
    .filter((budget) => budget.financialYear !== targetYear)
    .map((budget) => `<option value="${esc(budget.financialYear)}">Use ${esc(budget.financialYear)} operating structure</option>`)
    .join("");
  ctx.html(layout({
    title: "Create a budget",
    nav: TREASURER_NAV,
    active: "/budget",
    subtitle: "Start with just enough structure, then refine the pots before approval.",
    body: `
      ${message === undefined ? "" : banner(message.kind, `<p>${esc(message.text)}</p>`)}
      <div class="creator-card">
        <div><span class="step-kicker">New annual budget</span><h2>Build the working draft</h2><p>Copying a previous year brings across income, spending and allocation lines. Opening balances and one-off surplus decisions are never copied.</p></div>
        <form method="post" action="/budget/create">
          <label>Financial year</label>
          <input name="financialYear" value="${esc(targetYear)}" required inputmode="numeric" pattern="[0-9]{4}/[0-9]{2}">
          <label>Starting point</label>
          <select name="sourceYear"><option value="">Start with a clean draft</option>${sourceOptions}</select>
          <div class="actions"><button type="submit">Create draft budget</button><a class="button secondary-link" href="/budget">Cancel</a></div>
        </form>
      </div>
      <div class="cards creator-steps">
        <div class="card"><span class="step-number">1</span><strong>Set the plan</strong><p class="muted">Add income targets, chapter allocations and spending pots.</p></div>
        <div class="card"><span class="step-number">2</span><strong>Review together</strong><p class="muted">Check the totals and refine the draft with the President or another authorised officer.</p></div>
        <div class="card"><span class="step-number">3</span><strong>Approve</strong><p class="muted">Approval locks the plan while actual expenditure updates live.</p></div>
      </div>`,
  }));
}

/**
 * Discarding a draft is destructive and irreversible, so it asks for the year
 * to be typed rather than relying on a JavaScript confirm() — the confirmation
 * handler lives in an asset this page does not load, and a destructive action
 * must not depend on a script having run.
 */
function discardSection(budget: BudgetWithLines): string {
  if (budget.status !== "draft") return "";
  const lineCount = budget.lines.length;
  return `<details class="danger-zone">
    <summary>Discard this draft</summary>
    <p>Deletes the ${esc(budget.financialYear)} draft and ${lineCount === 0 ? "nothing else — it has no lines yet" : `its ${lineCount} budget line${lineCount === 1 ? "" : "s"}`}. Nothing in the ledger changes and no money moves. This cannot be undone.</p>
    <form method="post" action="/budget/delete">
      <input type="hidden" name="financialYear" value="${esc(budget.financialYear)}">
      <label for="confirm-discard">Type <strong>${esc(budget.financialYear)}</strong> to confirm</label>
      <input id="confirm-discard" name="confirmYear" required autocomplete="off" placeholder="${esc(budget.financialYear)}">
      <p class="actions"><button type="submit" class="secondary">Discard draft</button><a class="button secondary-link" href="${yearPath(budget.financialYear)}">Keep it</a></p>
    </form>
  </details>`;
}

function renderBudgetPage(ctx: Ctx, financialYear: string, message?: { readonly kind: "ok" | "bad"; readonly text: string }, pending?: Record<string,string>): void {
  const budget = getBudget(ctx.db, financialYear);
  const messageBanner = message === undefined ? "" : banner(message.kind, `<p>${esc(message.text)}</p>`);

  if (budget === undefined) {
    ctx.html(
      layout({
        title: "Budget",
        nav: TREASURER_NAV,
        active: "/budget",
        subtitle: `No budget exists yet for ${financialYear}.`,
        body: `
          ${messageBanner}
          ${yearNav(ctx, financialYear)}
          <div class="empty-state-card"><span class="step-kicker">${esc(financialYear)}</span><h2>Ready when you are</h2><p>There is no budget for this year yet. Create a working draft, or open FY2025/26 above to review last year.</p><div class="actions"><a class="button" href="/budget/create">Create ${esc(financialYear)} budget</a><a class="button secondary-link" href="${yearPath("2025/26")}">View FY2025/26</a></div></div>
        `,
      }),
    );
    return;
  }

  ctx.html(
    layout({
      title: "Budget",
      nav: TREASURER_NAV,
      active: "/budget",
      subtitle: `Financial year ${budget.financialYear} — ${budget.status}`,
      body: `
        ${messageBanner}
        ${yearNav(ctx, financialYear)}
        <div class="actions print-control"><a class="button" data-budget-export href="${yearPath(financialYear)}/spreadsheet">Download trustee budget (.xlsx)</a><span class="muted">Exports the published plan in the 2025/26 spreadsheet layout.</span></div>
        ${budget.status === "closed" ? `<div class="history-note"><strong>Past budget</strong><span>This year is read-only. Decisions and automatic close-outs are preserved below.</span></div>` : ""}
        ${budget.status !== "closed" ? renderBudgetPlan(ctx,budget,pending) : chapterFundingSection(ctx,budget)+nationalPlanSection(ctx,budget)+narrativeSection(ctx,budget)}
        <details><summary>Spending against the budget</summary>${budgetVsActualSection(ctx, budget)}</details>
        <details><summary>Budget setup</summary><p>Carry-forward and allocation lines are shown here for accounting setup.</p>${table(["Chapter","Category","Kind","Amount"],budget.lines.filter(line=>line.kind==="allocation"||line.kind==="carry_forward").map(line=>[line.chapterId===undefined?"National":esc(chapterNameFromDb(ctx.db,line.chapterId)),esc(line.category),esc(line.kind),money(line.amountPence)]))}</details>
        ${budget.status === "draft" && ctx.role === "treasurer" ? `<section id="add-budget-item"><h2>Add a budget item</h2><p>Add an extra cost or income source. Chapter funding is edited above.</p><form method="post" action="/budget/line"><input type="hidden" name="financialYear" value="${esc(financialYear)}"><input type="hidden" name="action" value="add"><input type="hidden" name="category" value="other"><label for="new-kind">Type</label><select id="new-kind" name="kind"><option value="cost">Spending cost</option><option value="income">Expected income</option></select><label for="new-area">Area</label><select id="new-area" name="chapterId"><option value="national">National</option>${listChapterRecords(ctx.db,{includeClosed:false}).filter(row=>!row.isNational).map(row=>`<option value="${esc(row.id)}">${esc(row.name)}</option>`).join('')}</select><label for="new-description">Description</label><input id="new-description" name="description" required><label for="new-amount">Amount (£)</label><input id="new-amount" name="amount" inputmode="decimal" required><div class="actions"><button type="submit">Add budget item</button></div></form></section>` : ""}
        <section id="trustee-decision" class="budget-review"><h2>Reserves and trustee decision</h2>${reservesSection(ctx)}${approveSection(ctx,budget)}</section>
        ${budget.status === "draft" && ctx.role === "treasurer" ? `<details id="budget-lines"><summary>Manage all budget items</summary><p>For removing items or changing their category. Publish changes above before using these controls.</p>${lineEditorSection(ctx,budget)}</details>${discardSection(budget)}` : ""}
        <details><summary>Budget history</summary>${budgetHistorySection(ctx, budget)}</details>
      `,
    }),
  );
}

// ------------------------------------------------------------------ actions

async function handleLine(ctx: Ctx): Promise<void> {
  const form = await ctx.form();
  const financialYear = (form["financialYear"] ?? "").trim();

  try {
    if (financialYear === "") throw new Error("Missing financial year.");
    requirePublishedWorkspace(ctx, financialYear);
    const action = form["action"] ?? "add";

    if (action === "delete") {
      const lineId = Number(form["lineId"]);
      if (!Number.isInteger(lineId)) throw new Error("Missing or invalid line id.");
      deleteLine(ctx.db, lineId, ctx.actor ?? "Raise Treasury");
      ctx.redirect(yearPath(financialYear));
      return;
    }

    const amountPence = parsePounds((form["amount"] ?? "").trim());
    const description = (form["description"] ?? "").trim();

    if (action === "update") {
      const lineId = Number(form["lineId"]);
      if (!Number.isInteger(lineId)) throw new Error("Missing or invalid line id.");
      const chapterId = (form["chapterId"] ?? "").trim();
      const category = (form["category"] ?? "").trim();
      if (category === "") throw new Error("A budget line needs a category.");
      updateLine(ctx.db, lineId, { chapterId: chapterId || undefined, category, amountPence, description }, ctx.actor ?? "Raise Treasury");
    } else {
      const chapterIdRaw = (form["chapterId"] ?? "").trim();
      const category = (form["category"] ?? "").trim();
      const kindRaw = form["kind"] ?? "";
      if (category === "") throw new Error("A budget line needs a category.");
      if (!(LINE_KINDS as readonly string[]).includes(kindRaw)) throw new Error(`Unknown budget line kind "${kindRaw}".`);
      const kind = kindRaw as BudgetLineKind;

      const existingBudget = getBudget(ctx.db, financialYear);
      const budgetId = existingBudget !== undefined ? existingBudget.id : createBudget(ctx.db, financialYear).id;

      addLine(ctx.db, budgetId, {
        ...(chapterIdRaw !== "" ? { chapterId: chapterIdRaw } : {}),
        category,
        kind,
        amountPence,
        description,
      }, ctx.actor ?? "Raise Treasury");
    }

    ctx.redirect(yearPath(financialYear));
  } catch (error) {
    renderBudgetPage(ctx, financialYear === "" ? currentFinancialYear() : financialYear, {
      kind: "bad",
      text: error instanceof Error ? error.message : String(error),
    });
  }
}

async function handleDelete(ctx: Ctx): Promise<void> {
  const form = await ctx.form();
  const financialYear = (form["financialYear"] ?? "").trim();
  try {
    if (financialYear === "") throw new Error("Missing financial year.");
    if ((form["confirmYear"] ?? "").trim() !== financialYear) {
      throw new Error(`Type ${financialYear} exactly to confirm you want the draft deleted. Nothing was deleted.`);
    }
    transact(ctx.db,()=>{deleteBudget(ctx.db, financialYear);ctx.db.prepare('DELETE FROM settings WHERE key=?').run(`budget.workspace.${financialYear}`);});
    ctx.redirect(`/budget?discarded=${encodeURIComponent(financialYear)}`);
  } catch (error) {
    renderBudgetPage(ctx, financialYear === "" ? currentFinancialYear() : financialYear, {
      kind: "bad",
      text: error instanceof Error ? error.message : String(error),
    });
  }
}

async function handleApprove(ctx: Ctx): Promise<void> {
  const form = await ctx.form();
  const financialYear = (form["financialYear"] ?? "").trim();
  const approvedBy = ctx.actor ?? "";

  try {
    if (financialYear === "") throw new Error("Missing financial year.");
    if (ctx.role !== "treasurer" && ctx.role !== "president") throw new Error("Only the Treasurer or President can record the trustees' approval.");
    requirePublishedWorkspace(ctx, financialYear);
    recordTrusteeApproval(ctx.db, financialYear, approvedBy, (form["decisionDate"] ?? "").trim(), (form["evidence"] ?? "").trim());
    ctx.redirect(yearPath(financialYear));
  } catch (error) {
    renderBudgetPage(ctx, financialYear === "" ? currentFinancialYear() : financialYear, {
      kind: "bad",
      text: error instanceof Error ? error.message : String(error),
    });
  }
}

async function handleNarrative(ctx: Ctx): Promise<void> {
  const form = await ctx.form();
  const year = (form["financialYear"] ?? "").trim();
  try {
    saveBudgetNarrative(ctx.db, year, { priorities: (form["priorities"] ?? "").trim(), assumptions: (form["assumptions"] ?? "").trim(), risks: (form["risks"] ?? "").trim(), treasurerNote: (form["treasurerNote"] ?? "").trim() }, ctx.actor ?? "Raise Treasury");
    ctx.redirect(yearPath(year));
  } catch (error) { renderBudgetPage(ctx, year || currentFinancialYear(), { kind: "bad", text: error instanceof Error ? error.message : String(error) }); }
}

async function handleSurplus(ctx: Ctx): Promise<void> {
  const form = await ctx.form();
  const year = (form["financialYear"] ?? "").trim();
  try {
    const budget = getBudget(ctx.db, year);
    if (budget === undefined || budget.status !== "draft") throw new Error("Only a draft can be edited.");
    const amount = parsePounds((form["amount"] ?? "").trim());
    if (amount < 0) throw new Error("The discretionary amount cannot be negative.");
    const lines = budget.lines.filter((line) => line.kind === "allocation" && line.category === "surplus_fund" && (!line.chapterId || line.chapterId === "national"));
    if (lines.length > 1) throw new Error("Multiple discretionary lines exist. Edit the budget lines first.");
    const line = lines[0];
    if (line !== undefined) updateLine(ctx.db, line.id, { amountPence: amount }, ctx.actor ?? "Raise Treasury");
    else if (amount > 0) addLine(ctx.db, budget.id, { chapterId: "national", category: "surplus_fund", kind: "allocation", amountPence: amount, description: "Annual discretionary opportunities" }, ctx.actor ?? "Raise Treasury");
    ctx.redirect(yearPath(year));
  } catch (error) { renderBudgetPage(ctx, year || currentFinancialYear(), { kind: "bad", text: error instanceof Error ? error.message : String(error) }); }
}

async function handleChapterForecast(ctx: Ctx): Promise<void> {
  const form = await ctx.form();
  const year = (form["financialYear"] ?? "").trim();
  try {
    const budget = getBudget(ctx.db, year);
    if (budget === undefined || budget.status !== "draft") throw new Error("Only a draft can be edited.");
    for (const chapter of listChapterRecords(ctx.db, { includeClosed: false }).filter((row) => !row.isNational)) {
      const amount = parsePounds((form[`forecast.${chapter.id}`] ?? "0").trim());
      if (amount < 0) throw new Error("Planned chapter spending cannot be negative.");
      const lines = budget.lines.filter((line) => line.chapterId === chapter.id && line.kind === "cost" && line.category === "chapter_spending");
      if (lines.length > 1) throw new Error(`More than one spending forecast exists for ${chapter.name}; edit the lines first.`);
      const line = lines[0];
      if (line !== undefined) updateLine(ctx.db, line.id, { amountPence: amount }, ctx.actor ?? "Raise Treasury");
      else if (amount > 0) addLine(ctx.db, budget.id, { chapterId: chapter.id, category: "chapter_spending", kind: "cost", amountPence: amount, description: `${chapter.name} planned activity` }, ctx.actor ?? "Raise Treasury");
    }
    ctx.redirect(yearPath(year));
  } catch (error) { renderBudgetPage(ctx, year || currentFinancialYear(), { kind: "bad", text: error instanceof Error ? error.message : String(error) }); }
}

async function handleSeed(ctx: Ctx): Promise<void> {
  try {
    const seeded = seedBudgetFromLegacy(ctx.db);
    ctx.redirect(yearPath(seeded.financialYear));
  } catch (error) {
    renderBudgetPage(ctx, "2025/26", { kind: "bad", text: error instanceof Error ? error.message : String(error) });
  }
}

async function handleCreate(ctx: Ctx): Promise<void> {
  const form = await ctx.form();
  const financialYear = (form["financialYear"] ?? "").trim();
  const sourceYear = (form["sourceYear"] ?? "").trim();
  try {
    const created = createBudgetFromTemplate(
      ctx.db,
      financialYear,
      ctx.actor ?? "Treasurer",
      sourceYear === "" ? undefined : sourceYear,
    );
    ctx.redirect(yearPath(created.financialYear));
  } catch (error) {
    renderBudgetCreator(ctx, { kind: "bad", text: error instanceof Error ? error.message : String(error) });
  }
}

async function handleAssign(ctx:Ctx):Promise<void>{const form=await ctx.form();const financialYear=form["financialYear"]??currentFinancialYear();try{assignBudgetLine(ctx.db,Number(form["ledgerEntryId"]),Number(form["budgetLineId"]));ctx.redirect(yearPath(financialYear));}catch(error){renderBudgetPage(ctx,financialYear,{kind:"bad",text:error instanceof Error?error.message:String(error)});}}

async function handleAllocations(ctx: Ctx): Promise<void> {
  const form = await ctx.form();
  const financialYear = (form["financialYear"] ?? "").trim();
  try {
    const allocations: Record<string, number> = {};
    for (const [key, value] of Object.entries(form)) {
      if (!key.startsWith("allocation.")) continue;
      allocations[key.slice("allocation.".length)] = parsePounds(value.trim());
    }
    setChapterAllocations(ctx.db, financialYear, allocations, ctx.actor ?? "Treasurer");
    ctx.redirect(yearPath(financialYear));
  } catch (error) {
    renderBudgetPage(ctx, financialYear || currentFinancialYear(), { kind: "bad", text: error instanceof Error ? error.message : String(error) });
  }
}

// ------------------------------------------------------------------ routes

export const budgetRoutes: readonly Route[] = [
  {method:'POST',path:'/budget/draft/revert',access:'treasurer',async handle(ctx){
    const form=await ctx.form();
    try {revertBudgetWorkspace(ctx,form);ctx.redirect(yearPath(form['financialYear']??currentFinancialYear()));}
    catch(error){renderBudgetPage(ctx,form['financialYear']??currentFinancialYear(),{kind:'bad',text:error instanceof Error?error.message:String(error)});}
  }},
  {method:'POST',path:'/budget/draft',access:'treasurer',async handle(ctx){
    const form=await ctx.form();
    try {ctx.text(JSON.stringify({version:saveBudgetWorkspace(ctx,form)}));}
    catch(error){ctx.text(JSON.stringify({error:error instanceof Error?error.message:String(error)}),error instanceof Error&&/session|published plan changed|Only a draft/.test(error.message)?409:400);}
  }},
  {method:"GET",path:"/budget/:year/spreadsheet",access:"authenticated",handle(ctx){const budget=getBudget(ctx.db,ctx.params['year']??'');if(!budget){ctx.html(layout({title:'Budget not found',nav:TREASURER_NAV,body:'<p>Choose a saved budget before downloading.</p>'}),404);return;}const file=buildBudgetWorkbook(ctx,budget);ctx.res.writeHead(200,{'content-type':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','content-disposition':`attachment; filename="Raise-Budget-${budget.financialYear.replace('/','-')}.xlsx"`,'content-length':String(file.length),'cache-control':'no-store','x-content-type-options':'nosniff'});ctx.res.end(file);}},
  {method:'POST',path:'/budget/plan',access:'treasurer',async handle(ctx){
    const form=await ctx.form();
    const year=form['financialYear']??currentFinancialYear();
    try {publishBudgetPlan(ctx,form);ctx.redirect(`${yearPath(year)}?saved=1`);}
    catch(error){
      const budget=getBudget(ctx.db,year);
      const matches=budget&&form['revision']===planRevision(budget)&&(form['workspaceRevision']??'')===(budgetWorkspace(ctx,year)?.version??'');
      renderBudgetPage(ctx,year,{kind:'bad',text:error instanceof Error?error.message:String(error)},matches?form:undefined);
    }
  }},
  { method: "POST", path: "/budget/surplus", access: "treasurer", handle: handleSurplus },
  { method: "POST", path: "/budget/narrative", access: "treasurer", handle: handleNarrative },
  { method: "POST", path: "/budget/chapter-forecast", access: "treasurer", handle: handleChapterForecast },
  { method: "POST", path: "/budget/allocations", access: "treasurer", handle: handleAllocations },
  {
    method: "POST",
    path: "/budget/assign",
    access: "treasurer",
    handle: handleAssign,
  },
  {
    method: "GET",
    path: "/budget",
    access: "authenticated",
    handle(ctx) {
      const discarded = ctx.query.get("discarded");
      renderBudgetPage(
        ctx,
        currentFinancialYear(),
        discarded === null ? undefined : { kind: "ok", text: `The ${discarded} draft budget was discarded. Nothing in the ledger changed.` },
      );
    },
  },
  {
    method: "POST",
    path: "/budget/delete",
    access: "treasurer",
    handle: (ctx) => handleDelete(ctx),
  },
  {
    method: "GET",
    path: "/budget/create",
    access: "treasurer",
    handle(ctx) {
      renderBudgetCreator(ctx);
    },
  },
  {
    method: "POST",
    path: "/budget/create",
    access: "treasurer",
    handle: (ctx) => handleCreate(ctx),
  },
  {
    method: "GET",
    path: "/budget/:year",
    access: "authenticated",
    handle(ctx) {
      const year = ctx.params["year"];
      renderBudgetPage(ctx, year !== undefined && year !== "" ? year : currentFinancialYear(),ctx.query?.get('saved')==='1'?{kind:'ok',text:'All budget changes published. The cash forecast and spreadsheet now use this plan.'}:undefined);
    },
  },
  {
    method: "POST",
    path: "/budget/line",
    access: "treasurer",
    handle: (ctx) => handleLine(ctx),
  },
  {
    method: "POST",
    path: "/budget/approve",
    access: "authenticated",
    handle: (ctx) => handleApprove(ctx),
  },
  {
    method: "POST",
    path: "/budget/seed",
    access: "treasurer",
    handle: (ctx) => handleSeed(ctx),
  },
];

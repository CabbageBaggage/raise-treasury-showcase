import type { Db } from "../db/index.ts";
import { nowIso, transact } from "../db/index.ts";
import { financialYearEnd, financialYearStart } from "../core/dates.ts";
import { formatPence } from "../core/money.ts";
import { requireChapter, chapterName } from "./chapters.ts";
import { fundBalances } from "./balances.ts";
import { getBooleanSetting, getPenceSetting } from "./settings.ts";

/**
 * The annual budget, over `budgets` / `budget_lines` (schema v2).
 *
 * A budget spreadsheet that hard-codes every figure with no formulas can end
 * up stating a reserves total that its own components contradict (the sample
 * settings demonstrate exactly that case). Nothing here is allowed to repeat
 * that: actuals in
 * `budgetVsActual` are computed from `ledger_entries` on every call, never
 * cached, and the reserves position surfaces a contradiction rather than
 * silently resolving it.
 */

// ------------------------------------------------------------------ types

export type BudgetStatus = "draft" | "approved" | "closed";
export type BudgetLineKind = "income" | "cost" | "allocation" | "carry_forward";
export type BudgetEventKind = "created" | "approved" | "historical_import" | "auto_closed" | "decision";

export type Budget = {
  readonly id: number;
  readonly financialYear: string;
  readonly status: BudgetStatus;
  readonly approvedBy: string;
  readonly approvedOn: string | undefined;
  readonly notes: string;
  readonly createdAt: string;
};

export type BudgetLine = {
  readonly id: number;
  readonly budgetId: number;
  readonly chapterId: string | undefined;
  readonly category: string;
  readonly kind: BudgetLineKind;
  readonly amountPence: number;
  readonly description: string;
};

export type BudgetWithLines = Budget & { readonly lines: readonly BudgetLine[] };

export type BudgetEvent = {
  readonly id: number;
  readonly budgetId: number;
  readonly kind: BudgetEventKind;
  readonly occurredAt: string;
  readonly actor: string;
  readonly amountPence: number | undefined;
  readonly detail: string;
};

// -------------------------------------------------------------- row mapping

type RawBudgetRow = {
  id: number;
  financialYear: string;
  status: string;
  approvedBy: string;
  approvedOn: string | null;
  notes: string;
  createdAt: string;
};

function mapBudgetRow(row: RawBudgetRow): Budget {
  return {
    id: row.id,
    financialYear: row.financialYear,
    status: row.status as BudgetStatus,
    approvedBy: row.approvedBy,
    approvedOn: row.approvedOn ?? undefined,
    notes: row.notes,
    createdAt: row.createdAt,
  };
}

type RawBudgetLineRow = {
  id: number;
  budgetId: number;
  chapterId: string | null;
  category: string;
  kind: string;
  amountPence: number;
  description: string;
};

function mapBudgetLineRow(row: RawBudgetLineRow): BudgetLine {
  return {
    id: row.id,
    budgetId: row.budgetId,
    chapterId: row.chapterId ?? undefined,
    category: row.category,
    kind: row.kind as BudgetLineKind,
    amountPence: row.amountPence,
    description: row.description,
  };
}

const BUDGET_COLUMNS = `
  id, financial_year AS financialYear, status, approved_by AS approvedBy, approved_on AS approvedOn, notes,
  created_at AS createdAt
`;

const BUDGET_LINE_COLUMNS = `
  id, budget_id AS budgetId, chapter_id AS chapterId, category, kind, amount_pence AS amountPence, description
`;

// ------------------------------------------------------------------ CRUD

function rawGetBudget(db: Db, financialYear: string): Budget | undefined {
  const row = db.prepare(`SELECT ${BUDGET_COLUMNS} FROM budgets WHERE financial_year = ?`).get(financialYear) as
    | RawBudgetRow
    | undefined;
  return row === undefined ? undefined : mapBudgetRow(row);
}

function requireBudget(db: Db, financialYear: string): Budget {
  const budget = rawGetBudget(db, financialYear);
  if (budget === undefined) throw new Error(`No budget exists for financial year ${financialYear}.`);
  return budget;
}

function requireDraftBudgetById(db: Db, budgetId: number): Budget {
  const row = db.prepare(`SELECT ${BUDGET_COLUMNS} FROM budgets WHERE id = ?`).get(budgetId) as RawBudgetRow | undefined;
  if (row === undefined) throw new Error(`No such budget ${budgetId}.`);
  const budget = mapBudgetRow(row);
  if (budget.status !== "draft") throw new Error(`The ${budget.financialYear} budget is ${budget.status} and cannot be edited.`);
  return budget;
}

function recordBudgetEvent(
  db: Db,
  budgetId: number,
  kind: BudgetEventKind,
  actor: string,
  detail: string,
  options: { readonly amountPence?: number; readonly occurredAt?: string } = {},
): void {
  db.prepare(
    `INSERT INTO budget_events (budget_id, kind, occurred_at, actor, amount_pence, detail)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(budgetId, kind, options.occurredAt ?? nowIso(), actor.trim() || "Raise Treasury", options.amountPence ?? null, detail);
}

export function listBudgetEvents(db: Db, budgetId: number): BudgetEvent[] {
  const rows = db.prepare(
    `SELECT id, budget_id AS budgetId, kind, occurred_at AS occurredAt, actor, amount_pence AS amountPence, detail
       FROM budget_events WHERE budget_id = ? ORDER BY occurred_at DESC, id DESC`,
  ).all(budgetId) as unknown as Array<{
    id: number; budgetId: number; kind: string; occurredAt: string; actor: string; amountPence: number | null; detail: string;
  }>;
  return rows.map((row) => ({
    id: row.id,
    budgetId: row.budgetId,
    kind: row.kind as BudgetEventKind,
    occurredAt: row.occurredAt,
    actor: row.actor,
    amountPence: row.amountPence ?? undefined,
    detail: row.detail,
  }));
}

export function listBudgetLines(db: Db, budgetId: number): BudgetLine[] {
  const rows = db
    .prepare(`SELECT ${BUDGET_LINE_COLUMNS} FROM budget_lines WHERE budget_id = ? ORDER BY kind, chapter_id, category`)
    .all(budgetId) as unknown as RawBudgetLineRow[];
  return rows.map(mapBudgetLineRow);
}

function insertBudget(db: Db, financialYear: string, notes: string, recordCreation: boolean): Budget {
  if (!/^\d{4}\/\d{2}$/.test(financialYear)) throw new Error("Use a financial year such as 2026/27.");
  const firstYear = Number.parseInt(financialYear.slice(0, 4), 10);
  const secondYear = Number.parseInt(financialYear.slice(5), 10);
  if ((firstYear + 1) % 100 !== secondYear) throw new Error("The financial year must cover consecutive years, such as 2026/27.");
  if (rawGetBudget(db, financialYear) !== undefined) {
    throw new Error(`A budget for ${financialYear} already exists.`);
  }
  db.prepare(
    `INSERT INTO budgets (financial_year, status, approved_by, approved_on, notes, created_at)
     VALUES (?, 'draft', '', NULL, ?, ?)`,
  ).run(financialYear, notes, nowIso());
  const created = requireBudget(db, financialYear);
  if (recordCreation) recordBudgetEvent(db, created.id, "created", "Raise Treasury", `Draft ${financialYear} budget created.`);
  return created;
}

/** Create a new draft budget for a financial year (e.g. "2025/26"). */
export function createBudget(db: Db, financialYear: string, notes = ""): Budget {
  return insertBudget(db, financialYear, notes, true);
}

export function getBudget(db: Db, financialYear: string): BudgetWithLines | undefined {
  const budget = rawGetBudget(db, financialYear);
  if (budget === undefined) return undefined;
  return { ...budget, lines: listBudgetLines(db, budget.id) };
}

export function listBudgets(db: Db): Budget[] {
  const rows = db.prepare(`SELECT ${BUDGET_COLUMNS} FROM budgets ORDER BY financial_year DESC`).all() as unknown as RawBudgetRow[];
  return rows.map(mapBudgetRow);
}

export type AddBudgetLineInput = {
  readonly chapterId?: string;
  readonly category: string;
  readonly kind: BudgetLineKind;
  readonly amountPence: number;
  readonly description?: string;
  /** Only the one-time template copy may preserve a historical, unattributed sponsor assumption. */
  readonly legacyUnassignedSponsor?: boolean;
};

export function addLine(db: Db, budgetId: number, input: AddBudgetLineInput, actor?: string): number {
  requireDraftBudgetById(db, budgetId);
  if (input.kind === "income" && input.category === "sponsorship_income" && (!input.chapterId || input.chapterId === "national") && !input.legacyUnassignedSponsor) {
    throw new Error("Sponsor income is chapter restricted. Choose a chapter for this line.");
  }
  const result = db
    .prepare(
      `INSERT INTO budget_lines (budget_id, chapter_id, category, kind, amount_pence, description)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(budgetId, input.chapterId ?? "national", input.category, input.kind, input.amountPence, input.description ?? "");
  const id = Number(result.lastInsertRowid);
  if (actor !== undefined) recordBudgetEvent(db, budgetId, "decision", actor, `Added budget line ${id}: ${input.category} (${input.chapterId ?? "national"}) ${formatPence(input.amountPence)}.`);
  return id;
}

export type UpdateBudgetLineInput = {
  readonly chapterId?: string | undefined;
  readonly category?: string;
  readonly kind?: BudgetLineKind;
  readonly amountPence?: number;
  readonly description?: string;
};

function getLine(db: Db, lineId: number): BudgetLine | undefined {
  const row = db.prepare(`SELECT ${BUDGET_LINE_COLUMNS} FROM budget_lines WHERE id = ?`).get(lineId) as
    | RawBudgetLineRow
    | undefined;
  return row === undefined ? undefined : mapBudgetLineRow(row);
}

export function updateLine(db: Db, lineId: number, input: UpdateBudgetLineInput, actor = "Raise Treasury"): void {
  const existing = getLine(db, lineId);
  if (existing === undefined) throw new Error(`No such budget line ${lineId}.`);
  requireDraftBudgetById(db, existing.budgetId);

  const chapterId = Object.hasOwn(input, "chapterId") ? input.chapterId : existing.chapterId;
  const category = input.category ?? existing.category;
  const kind = input.kind ?? existing.kind;
  const amountPence = input.amountPence ?? existing.amountPence;
  const description = input.description ?? existing.description;

  if (chapterId === existing.chapterId && category === existing.category && kind === existing.kind &&
      amountPence === existing.amountPence && description === existing.description) return;
  if (kind === "income" && category === "sponsorship_income" && (!chapterId || chapterId === "national")) {
    throw new Error("Sponsor income is chapter restricted. Choose a chapter before changing this line.");
  }

  db.prepare(`UPDATE budget_lines SET chapter_id = ?, category = ?, kind = ?, amount_pence = ?, description = ? WHERE id = ?`).run(
    chapterId ?? null,
    category,
    kind,
    amountPence,
    description,
    lineId,
  );
  recordBudgetEvent(db, existing.budgetId, "decision", actor, `Budget line ${lineId} changed: ${existing.category} (${existing.chapterId ?? "national"}) ${formatPence(existing.amountPence)} → ${category} (${chapterId ?? "national"}) ${formatPence(amountPence)}.`);
}

export function deleteLine(db: Db, lineId: number, actor = "Raise Treasury"): void {
  const existing = getLine(db, lineId);
  if (existing === undefined) throw new Error(`No such budget line ${lineId}.`);
  requireDraftBudgetById(db, existing.budgetId);
  db.prepare(`DELETE FROM budget_lines WHERE id = ?`).run(lineId);
  recordBudgetEvent(db, existing.budgetId, "decision", actor, `Removed budget line ${lineId}: ${existing.category} (${existing.chapterId ?? "national"}) ${formatPence(existing.amountPence)}.`);
}

/**
 * Discard a draft budget outright — the way out of a year created to try the
 * page, or set up wrongly, which otherwise sits in the year switcher forever.
 *
 * Only a draft can go. An approved or closed budget is a financial record that
 * the accounts and the reserves position read, so those refuse and say so.
 *
 * The ledger check is the one that matters. `assignBudgetLine` will attribute real
 * expenditure to a draft's lines, and deleting those lines would silently strip
 * that attribution off entries already in the books — spending would still be
 * in the ledger but would stop counting against any budget, which is exactly
 * the kind of quiet drift this system exists to prevent. So an attributed
 * draft refuses and names the count instead of detaching anything.
 */
export function deleteBudget(db: Db, financialYear: string): Budget {
  return transact(db, () => {
    const budget = requireBudget(db, financialYear);
    if (budget.status !== "draft") {
      throw new Error(
        `The ${financialYear} budget is ${budget.status}, so it cannot be deleted. ` +
          "Only a draft that has never been approved can be discarded.",
      );
    }

    const attributed = db
      .prepare(
        `SELECT COUNT(*) AS count FROM ledger_entries
          WHERE budget_line_id IN (SELECT id FROM budget_lines WHERE budget_id = ?)`,
      )
      .get(budget.id) as { count: number };
    if (attributed.count > 0) {
      throw new Error(
        `${attributed.count} ledger ${attributed.count === 1 ? "entry is" : "entries are"} attributed to a line in the ` +
          `${financialYear} draft. Unassign that spending first, so none of it silently loses its budget.`,
      );
    }

    db.prepare(`DELETE FROM budget_events WHERE budget_id = ?`).run(budget.id);
    db.prepare(`DELETE FROM budget_lines WHERE budget_id = ?`).run(budget.id);
    db.prepare(`DELETE FROM budgets WHERE id = ?`).run(budget.id);
    return budget;
  });
}

export function approveBudget(db: Db, financialYear: string, approvedBy: string): Budget {
  const budget = requireBudget(db, financialYear);
  if (budget.status !== "draft") {
    throw new Error(`Cannot approve the ${financialYear} budget: its status is already '${budget.status}'.`);
  }
  if (approvedBy.trim() === "") {
    throw new Error("A budget approval must record who approved it.");
  }
  db.prepare(`UPDATE budgets SET status = 'approved', approved_by = ?, approved_on = ? WHERE id = ?`).run(
    approvedBy.trim(),
    nowIso(),
    budget.id,
  );
  recordBudgetEvent(db, budget.id, "approved", approvedBy.trim(), `${financialYear} budget approved.`);
  return requireBudget(db, financialYear);
}

/** A national officer records an external trustee decision; this does not give trustees accounts. */
export function recordTrusteeApproval(db: Db, financialYear: string, recordedBy: string, decisionDate: string, evidence: string): Budget {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(decisionDate) || !Number.isFinite(Date.parse(`${decisionDate}T00:00:00Z`)) ||
      new Date(`${decisionDate}T00:00:00Z`).toISOString().slice(0, 10) !== decisionDate || decisionDate > nowIso().slice(0, 10)) {
    throw new Error("Enter the date of the trustees' decision (today or earlier).");
  }
  if (evidence.trim().length < 5) throw new Error("Record a minute, resolution, or other reference to the trustees' decision.");
  if (recordedBy.trim() === "") throw new Error("The officer recording the decision must be identified.");
  return transact(db, () => {
    const budget = requireBudget(db, financialYear);
    if (budget.status !== "draft") throw new Error(`The ${financialYear} budget is already ${budget.status}.`);
    const unattributed = getBudget(db, financialYear)?.lines.some((line) => line.kind === "income" && line.category === "sponsorship_income" && (!line.chapterId || line.chapterId === "national") && line.amountPence !== 0);
    if (unattributed) throw new Error("Assign expected sponsor income to its chapter before recording trustee approval.");
    db.prepare(`UPDATE budgets SET status='approved', approved_by=?, approved_on=? WHERE id=?`).run(recordedBy.trim(), decisionDate, budget.id);
    recordBudgetEvent(db, budget.id, "approved", recordedBy.trim(), `Trustees approved on ${decisionDate}. Evidence/reference: ${evidence.trim()}`);
    return requireBudget(db, financialYear);
  });
}

export type BudgetNarrative = { priorities: string; assumptions: string; risks: string; treasurerNote: string };
const NARRATIVE_PREFIX = "raise-budget-narrative-v1:";
export function budgetNarrative(budget: Budget): BudgetNarrative {
  const empty = { priorities: "", assumptions: "", risks: "", treasurerNote: "" };
  if (!budget.notes.startsWith(NARRATIVE_PREFIX)) return {
    ...empty,
    treasurerNote: /^(Created as a blank draft|Created by .+ using the operating structure)/.test(budget.notes) ? "" : budget.notes,
  };
  try {
    const value: unknown = JSON.parse(budget.notes.slice(NARRATIVE_PREFIX.length));
    if (typeof value !== "object" || value === null) return empty;
    const fields = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(empty).map((key) => [key, typeof fields[key] === "string" ? fields[key] : ""])) as BudgetNarrative;
  } catch { return empty; }
}
export function saveBudgetNarrative(db: Db, financialYear: string, narrative: BudgetNarrative, actor: string): boolean {
  const budget = requireBudget(db, financialYear);
  if (budget.status !== "draft") throw new Error("Only a draft can be edited.");
  const before = budgetNarrative(budget);
  if (Object.keys(before).every((key) => before[key as keyof BudgetNarrative] === narrative[key as keyof BudgetNarrative])) return false;
  for (const value of Object.values(narrative)) if (value.length > 4000) throw new Error("Each note must be 4,000 characters or fewer.");
  db.prepare("UPDATE budgets SET notes=? WHERE id=?").run(NARRATIVE_PREFIX + JSON.stringify(narrative), budget.id);
  recordBudgetEvent(db, budget.id, "decision", actor.trim() || "Raise Treasury", "Budget context and Treasurer's note updated.");
  return true;
}

export function createBudgetFromTemplate(
  db: Db,
  financialYear: string,
  actor: string,
  sourceFinancialYear?: string,
): BudgetWithLines {
  return transact(db, () => {
    const source = sourceFinancialYear === undefined ? undefined : getBudget(db, sourceFinancialYear);
    if (sourceFinancialYear !== undefined && source === undefined) {
      throw new Error(`No ${sourceFinancialYear} budget exists to use as a starting point.`);
    }
    const created = createBudget(
      db,
      financialYear,
      source === undefined
        ? `Created as a blank draft by ${actor}.`
        : `Created by ${actor} using the operating structure from ${source.financialYear}. Amounts remain editable until approval.`,
    );
    if (source !== undefined) {
      for (const line of source.lines) {
        if (
          line.kind === "carry_forward" ||
          line.category === "unallocated_surplus" ||
          line.category === "opportunity_fund" ||
          line.category === "surplus_fund"
        ) continue;
        addLine(db, created.id, {
          ...(line.chapterId === undefined ? {} : { chapterId: line.chapterId }),
          category: line.category,
          kind: line.kind,
          amountPence: line.amountPence,
          description: line.description,
          ...(line.kind === "income" && line.category === "sponsorship_income" && (!line.chapterId || line.chapterId === "national") ? { legacyUnassignedSponsor: true } : {}),
        });
      }
      recordBudgetEvent(
        db,
        created.id,
        "decision",
        actor,
        `Copied ${source.lines.filter((line) => line.kind !== "carry_forward" && !["unallocated_surplus", "opportunity_fund", "surplus_fund"].includes(line.category)).length} reusable lines from ${source.financialYear}. Carry-forwards and annual surplus-fund decisions were not copied.`,
      );
    }
    const loaded = getBudget(db, financialYear);
    if (loaded === undefined) throw new Error("Creating the budget failed unexpectedly.");
    return loaded;
  });
}

/**
 * Replace the chapter-funding decisions in a draft in one transaction.
 * These lines record budget authority only: approving a plan does not move
 * cash. A Treasurer must still make an audited internal transfer separately.
 */
export function setChapterAllocations(
  db: Db,
  financialYear: string,
  allocations: Readonly<Record<string, number>>,
  actor: string,
): BudgetWithLines {
  return transact(db, () => {
    const budget = requireBudget(db, financialYear);
    if (budget.status !== "draft") throw new Error(`The ${financialYear} budget is ${budget.status} and cannot be edited.`);
    const chapters = db.prepare(`SELECT id FROM chapters WHERE is_national = 0 AND status <> 'closed'`).all() as unknown as Array<{ id: string }>;
    const permitted = new Set(chapters.map((chapter) => chapter.id));
    for (const [chapterId, amountPence] of Object.entries(allocations)) {
      if (!permitted.has(chapterId)) throw new Error(`Cannot allocate funding to unknown or closed chapter ${chapterId}.`);
      if (!Number.isSafeInteger(amountPence) || amountPence < 0) throw new Error("Chapter allocations must be zero or a positive amount.");
    }
    const existing = getBudget(db, financialYear)?.lines.filter((line) => line.kind === "allocation" && line.category === "chapter_funding") ?? [];
    if (chapters.every((chapter) => existing.filter((line) => line.chapterId === chapter.id).reduce((sum, line) => sum + line.amountPence, 0) === (allocations[chapter.id] ?? 0))) {
      return getBudget(db, financialYear)!;
    }
    db.prepare(`DELETE FROM budget_lines WHERE budget_id = ? AND kind = 'allocation' AND category = 'chapter_funding'`).run(budget.id);
    const insert = db.prepare(
      `INSERT INTO budget_lines (budget_id, chapter_id, category, kind, amount_pence, description)
       VALUES (?, ?, 'chapter_funding', 'allocation', ?, ?)`,
    );
    let total = 0;
    for (const chapter of chapters) {
      const amount = allocations[chapter.id] ?? 0;
      if (amount === 0) continue;
      insert.run(budget.id, chapter.id, amount, `${chapterName(chapter.id)} annual funding allocation.`);
      total += amount;
    }
    recordBudgetEvent(db, budget.id, "decision", actor.trim() || "Raise Treasury", `Chapter funding plan updated: ${formatPence(total)} across ${Object.values(allocations).filter((amount) => amount > 0).length} chapters. No cash moved.`, { amountPence: total });
    const loaded = getBudget(db, financialYear);
    if (loaded === undefined) throw new Error("Saving chapter allocations failed unexpectedly.");
    return loaded;
  });
}

export type BudgetPlanScope = {
  readonly chapterId: string;
  readonly plannedCostsPence: number;
  readonly plannedAllocationsPence: number;
  readonly expectedIncomePence: number;
  readonly netPlannedExpenditurePence: number;
};

/**
 * Show what the plan consumes after expected income, without treating a
 * carry-forward as new income or pretending a budget decision moved cash.
 */
export function budgetPlanByScope(budget: BudgetWithLines): BudgetPlanScope[] {
  const totals = new Map<string, { costs: number; allocations: number; income: number }>();
  for (const line of budget.lines) {
    if (line.kind === "carry_forward") continue;
    const chapterId = line.chapterId ?? "national";
    const current = totals.get(chapterId) ?? { costs: 0, allocations: 0, income: 0 };
    const amount = Math.abs(line.amountPence);
    if (line.kind === "cost") current.costs += amount;
    if (line.kind === "allocation") current.allocations += amount;
    if (line.kind === "income" && !(line.category === "sponsorship_income" && chapterId === "national")) current.income += amount;
    totals.set(chapterId, current);
  }
  return [...totals.entries()]
    .map(([chapterId, value]) => ({
      chapterId,
      plannedCostsPence: value.costs,
      plannedAllocationsPence: value.allocations,
      expectedIncomePence: value.income,
      netPlannedExpenditurePence: value.costs + value.allocations - value.income,
    }))
    .sort((left, right) => left.chapterId === "national" ? -1 : right.chapterId === "national" ? 1 : left.chapterId.localeCompare(right.chapterId));
}

export function closeEndedBudgets(db: Db, today = nowIso().slice(0, 10)): string[] {
  const closed: string[] = [];
  for (const budget of listBudgets(db)) {
    if (budget.status !== "approved" || financialYearEnd(budget.financialYear) >= today) continue;
    const rows = budgetVsActual(db, budget.financialYear).filter((row) => row.kind === "cost");
    const unusedPence = rows.reduce(
      (total, row) => total + Math.max(0, Math.abs(row.budgetedPence) - Math.abs(row.actualPence)),
      0,
    );
    const overspentPence = rows.reduce(
      (total, row) => total + Math.max(0, Math.abs(row.actualPence) - Math.abs(row.budgetedPence)),
      0,
    );
    transact(db, () => {
      db.prepare(`UPDATE budgets SET status = 'closed' WHERE id = ? AND status = 'approved'`).run(budget.id);
      recordBudgetEvent(
        db,
        budget.id,
        "auto_closed",
        "Raise Treasury",
        `${budget.financialYear} closed automatically after ${financialYearEnd(budget.financialYear)}. ${formatPence(unusedPence)} across spending pots was unused${overspentPence > 0 ? ` and ${formatPence(overspentPence)} was over budget` : ""}. Budget authority lapsed; no cash movement was created because money remains in its existing ledger fund and chapter.`,
        { amountPence: unusedPence },
      );
    });
    closed.push(budget.financialYear);
  }
  return closed;
}

// ------------------------------------------------------------ budget vs actual

export type BudgetVsActualRow = {
  readonly lineId: number;
  readonly chapterId: string | undefined;
  readonly category: string;
  readonly kind: BudgetLineKind;
  readonly description: string;
  /** As budgeted, but sign-normalised to match the ledger: costs are negative. */
  readonly budgetedPence: number;
  /** SUM(ledger_entries.amount_pence) for this chapter/category/year, computed fresh. */
  readonly actualPence: number;
  readonly variancePence: number;
};

/** Costs are entered as a positive magnitude; the ledger records them as an outflow. */
function signedBudgetedPence(line: BudgetLine): number {
  return line.kind === "cost" ? -Math.abs(line.amountPence) : line.amountPence;
}

/**
 * The actual figure for one (chapter, category) pair within a financial
 * year, read straight from `ledger_entries` — never stored, never cached.
 * Exported on its own so it can be checked independently of a persisted
 * `budgets` row (useful against a read-only database, e.g. treasury.db).
 */
export function actualPenceForChapterCategory(
  db: Db,
  chapterId: string | undefined,
  category: string,
  financialYear: string,
): number {
  // A budget line with no chapter (e.g. a lump-sum national allocation not
  // yet broken down per chapter) has no single ledger chapter to sum against.
  // Reporting 0 here — rather than guessing which chapter it landed in — is
  // the honest answer; the resulting variance discloses the gap instead of
  // hiding it.
  if (chapterId === undefined) return 0;

  const start = financialYearStart(financialYear);
  const end = financialYearEnd(financialYear);
  const row = db
    .prepare(
      `SELECT CAST(COALESCE(SUM(amount_pence), 0) AS INTEGER) AS total
       FROM ledger_entries
       WHERE chapter_id = ? AND category = ? AND entry_date >= ? AND entry_date <= ?`,
    )
    .get(chapterId, category, start, end) as { total: number };
  return row.total;
}

export function budgetVsActual(db: Db, financialYear: string): BudgetVsActualRow[] {
  const budget = getBudget(db, financialYear);
  if (budget === undefined) {
    throw new Error(`No budget exists for financial year ${financialYear}. Create or seed one first.`);
  }

  return budget.lines.map((line) => {
    const budgetedPence = signedBudgetedPence(line);
    const bounds = { start: financialYearStart(financialYear), end: financialYearEnd(financialYear) };
    const actual = db.prepare(`SELECT CAST(COALESCE(SUM(amount_pence),0) AS INTEGER) AS total FROM ledger_entries WHERE budget_line_id = ? AND entry_date >= ? AND entry_date <= ?`).get(line.id,bounds.start,bounds.end) as {total:number};
    const actualPence = actual.total;
    return {
      lineId: line.id,
      chapterId: line.chapterId,
      category: line.category,
      kind: line.kind,
      description: line.description,
      budgetedPence,
      actualPence,
      variancePence: actualPence - budgetedPence,
    };
  });
}

export type UnassignedBudgetExpenditure = { readonly id:number; readonly entryDate:string; readonly chapterId:string; readonly category:string; readonly description:string; readonly amountPence:number };

export function unassignedBudgetExpenditure(db:Db,financialYear:string):UnassignedBudgetExpenditure[]{
  return db.prepare(
    `SELECT id, entry_date AS entryDate, chapter_id AS chapterId, category, description,
            amount_pence AS amountPence
       FROM ledger_entries
      WHERE amount_pence < 0
        AND budget_line_id IS NULL
        AND kind = 'external'
        AND fund IN ('unrestricted', 'chapter_restricted')
        AND category IN (
          'chapter_activity', 'technology', 'insurance', 'payment_fees',
          'bank_charges', 'independent_examination', 'other'
        )
        AND entry_date >= ? AND entry_date <= ?
      ORDER BY entry_date DESC, id DESC`,
  ).all(financialYearStart(financialYear),financialYearEnd(financialYear)) as unknown as UnassignedBudgetExpenditure[];
}

export function assignBudgetLine(db:Db,ledgerEntryId:number,budgetLineId:number):void{
  const entry=db.prepare(`SELECT chapter_id AS chapterId,entry_date AS entryDate,amount_pence AS amountPence,kind,fund,category FROM ledger_entries WHERE id=?`).get(ledgerEntryId) as {chapterId:string;entryDate:string;amountPence:number;kind:string;fund:string;category:string}|undefined;
  const line=db.prepare(`SELECT bl.chapter_id AS chapterId,b.financial_year AS financialYear,bl.kind FROM budget_lines bl JOIN budgets b ON b.id=bl.budget_id WHERE bl.id=?`).get(budgetLineId) as {chapterId:string|null;financialYear:string;kind:string}|undefined;
  if(entry===undefined||line===undefined)throw new Error("Choose a valid expenditure and budget pot.");
  const operatingCategories = new Set(["chapter_activity","technology","insurance","payment_fees","bank_charges","independent_examination","other"]);
  if(entry.amountPence>=0||entry.kind!=="external"||!(["unrestricted","chapter_restricted"] as const).includes(entry.fund as "unrestricted"|"chapter_restricted")||!operatingCategories.has(entry.category)||line.kind!=="cost")throw new Error("Only external operating expenditure can be assigned to a spending pot.");
  if((line.chapterId ?? "national")!==entry.chapterId)throw new Error("The budget pot must belong to the same chapter or National scope.");
  if(entry.entryDate<financialYearStart(line.financialYear)||entry.entryDate>financialYearEnd(line.financialYear))throw new Error("The budget pot belongs to a different financial year.");
  db.prepare(`UPDATE ledger_entries SET budget_line_id=? WHERE id=?`).run(budgetLineId,ledgerEntryId);
}

// --------------------------------------------------------------- reserves

export type ReservesComponent = {
  readonly label: string;
  readonly targetPence: number;
  readonly minimumPence: number;
};

export type ReservesPosition = {
  readonly currentUnrestrictedPence: number;
  /** The policy's own headline figures — £1,600 / £500 in the sample settings. */
  readonly statedTargetPence: number;
  readonly statedMinimumPence: number;
  /** What the six components actually add up to — £2,800 / £850. */
  readonly componentTargetTotalPence: number;
  readonly componentMinimumTotalPence: number;
  readonly components: readonly ReservesComponent[];
  /** True while the stated totals and the component sums disagree. */
  readonly componentsContradictStated: boolean;
  /** Which figure is actually in force, per the `reserves.derive_total_from_components` switch. */
  readonly derivesFromComponents: boolean;
  readonly targetPence: number;
  readonly minimumPence: number;
  readonly aboveTarget: boolean;
  readonly aboveMinimum: boolean;
};

/**
 * The reserves-policy position: current unrestricted funds against the
 * policy. The sample 2025/26 policy states a target of £1,600 and a minimum of
 * £500, but its own six components sum to £2,800 and £850 — neither
 * total is silently picked. Both are always reported, plus an explicit flag
 * when they disagree, so the contradiction is visible rather than resolved
 * by whichever number is typed into a summary cell.
 */
export function reservesPosition(db: Db): ReservesPosition {
  const statedTargetPence = getPenceSetting(db, "reserves.target_pence");
  const statedMinimumPence = getPenceSetting(db, "reserves.minimum_pence");

  const components: ReservesComponent[] = [
    {
      label: "Admin",
      targetPence: getPenceSetting(db, "reserves.component_admin_target_pence"),
      minimumPence: getPenceSetting(db, "reserves.component_admin_minimum_pence"),
    },
    {
      label: "Donation fees",
      targetPence: getPenceSetting(db, "reserves.component_fees_target_pence"),
      minimumPence: getPenceSetting(db, "reserves.component_fees_minimum_pence"),
    },
    {
      label: "50% of chapter costs",
      targetPence: getPenceSetting(db, "reserves.component_chapters_target_pence"),
      minimumPence: getPenceSetting(db, "reserves.component_chapters_minimum_pence"),
    },
  ];

  const componentTargetTotalPence = components.reduce((total, component) => total + component.targetPence, 0);
  const componentMinimumTotalPence = components.reduce((total, component) => total + component.minimumPence, 0);
  const derivesFromComponents = getBooleanSetting(db, "reserves.derive_total_from_components");

  const targetPence = derivesFromComponents ? componentTargetTotalPence : statedTargetPence;
  const minimumPence = derivesFromComponents ? componentMinimumTotalPence : statedMinimumPence;

  const currentUnrestrictedPence = fundBalances(db).find((balance) => balance.fund === "unrestricted")?.balancePence ?? 0;

  return {
    currentUnrestrictedPence,
    statedTargetPence,
    statedMinimumPence,
    componentTargetTotalPence,
    componentMinimumTotalPence,
    components,
    componentsContradictStated: componentTargetTotalPence !== statedTargetPence || componentMinimumTotalPence !== statedMinimumPence,
    derivesFromComponents,
    targetPence,
    minimumPence,
    aboveTarget: currentUnrestrictedPence >= targetPence,
    aboveMinimum: currentUnrestrictedPence >= minimumPence,
  };
}

// ---------------------------------------------------------- legacy seed

/**
 * FY2025/26, from the sample budget proposal for that year. SYNTHETIC DATA:
 * the figures are invented for the public showcase. These are the 13
 * chapters' carry-forward-into-FY25/26 figures. They exclude the "Misc -
 * Pending Donation" pseudo-row (see chapters.ts: it is not a chapter) and
 * the "+£200" style annotations a budget sheet might put next to some
 * chapters, which are the national funding *allocation* (seeded separately
 * below), not carry-forward.
 */
export const CHAPTER_CARRY_FORWARD_SEED: readonly { readonly chapterId: string; readonly amountPence: number }[] = [
  { chapterId: requireChapter("Bristol"), amountPence: 0 },
  { chapterId: requireChapter("Cambridge"), amountPence: 702_318 },
  { chapterId: requireChapter("Durham"), amountPence: 9_861 },
  { chapterId: requireChapter("Edinburgh"), amountPence: 0 },
  { chapterId: requireChapter("Glasgow"), amountPence: 21_437 },
  { chapterId: requireChapter("Leeds"), amountPence: 2_150 },
  { chapterId: requireChapter("Oxford"), amountPence: 54_212 },
  { chapterId: requireChapter("Sheffield"), amountPence: 150 },
  { chapterId: requireChapter("UCL"), amountPence: 3_522 },
  { chapterId: requireChapter("LSE"), amountPence: 0 },
  { chapterId: requireChapter("Warwick"), amountPence: 3_250 },
  { chapterId: requireChapter("Alumni"), amountPence: 5_400 },
  { chapterId: requireChapter("Workplaces"), amountPence: 1_800 },
];

/**
 * In the sample, the 13 chapters above sum to £8,041.00, £80 short of the
 * £8,121.00 the sample budget's own summary states (and which reconciles
 * exactly: £8,121.00 chapter + £6,812.04 national = £14,933.04, the sample
 * FY24/25 closing this reconstruction is anchored on). The missing £80 is
 * the "Misc - Pending Donation" pseudo-row, which the sample budget lumps in
 * with the chapter block although it is not a chapter (see chapters.ts). It
 * is seeded below as its own unscoped carry-forward line so the total
 * reconciles openly instead of silently.
 */
export const MISC_PENDING_DONATION_CARRY_FORWARD_PENCE = 8_000;

export const CHAPTER_CARRY_FORWARD_EXPECTED_TOTAL_PENCE = 812_100; // £8,121.00

/**
 * Refuses (throws) unless the given carry-forward lines plus the Misc -
 * Pending Donation £80 sum to exactly £8,121.00. Exported so it can be unit
 * tested directly against a deliberately wrong figure, and used internally
 * by `seedBudgetFromLegacy` as a guard before writing anything.
 */
export function assertChapterCarryForwardTotal(lines: readonly { readonly amountPence: number }[]): void {
  const total = lines.reduce((sum, line) => sum + line.amountPence, 0) + MISC_PENDING_DONATION_CARRY_FORWARD_PENCE;
  if (total !== CHAPTER_CARRY_FORWARD_EXPECTED_TOTAL_PENCE) {
    throw new Error(
      `Chapter carry-forward lines (plus the £80 Misc - Pending Donation line) sum to ${formatPence(total)}, not ` +
        `${formatPence(CHAPTER_CARRY_FORWARD_EXPECTED_TOTAL_PENCE)}. That figure, plus national £6,812.04, is the ` +
        `£14,933.04 FY25/26 opening the reconstruction is anchored on — refusing to seed a budget that doesn't ` +
        `reconcile to it.`,
    );
  }
}

const LEGACY_BUDGET_FINANCIAL_YEAR = "2025/26";

const HISTORICAL_ZERO_PLAN_COST_LINES: readonly {
  readonly chapterId: string;
  readonly category: string;
  readonly description: string;
}[] = [
  {
    chapterId: "cambridge",
    category: "chapter_activity",
    description: "Cambridge chapter activity: not budgeted in the original sample FY2025/26 proposal.",
  },
  {
    chapterId: "durham",
    category: "chapter_activity",
    description: "Durham chapter activity: not budgeted in the original sample FY2025/26 proposal.",
  },
  {
    chapterId: "national",
    category: "bank_charges",
    description: "Bank charges: not budgeted in the original sample FY2025/26 proposal.",
  },
  {
    chapterId: "national",
    category: "other",
    description: "Other National costs: not budgeted in the original sample FY2025/26 proposal.",
  },
];

/**
 * Add the exact historical attribution that migration 010 applies to an
 * existing database. A brand-new reconstruction runs its migrations
 * before the FY2025/26 budget or ledger exists, so the same idempotent rule
 * also has to run after the legacy budget has been seeded.
 */
function attributeHistoricalOperatingCosts(db: Db, budgetId: number): void {
  const insertLine = db.prepare(
    `INSERT INTO budget_lines (budget_id, chapter_id, category, kind, amount_pence, description)
     SELECT ?, ?, ?, 'cost', 0, ?
      WHERE NOT EXISTS (
        SELECT 1 FROM budget_lines
         WHERE budget_id = ? AND chapter_id = ? AND category = ? AND kind = 'cost'
      )`,
  );
  for (const line of HISTORICAL_ZERO_PLAN_COST_LINES) {
    insertLine.run(
      budgetId,
      line.chapterId,
      line.category,
      line.description,
      budgetId,
      line.chapterId,
      line.category,
    );
  }

  db.prepare(
    `UPDATE ledger_entries
        SET budget_line_id = (
          SELECT bl.id FROM budget_lines bl
           WHERE bl.budget_id = ?
             AND bl.kind = 'cost'
             AND bl.chapter_id = ledger_entries.chapter_id
             AND bl.category = ledger_entries.category
        )
      WHERE budget_line_id IS NULL
        AND kind = 'external'
        AND amount_pence < 0
        AND entry_date >= ? AND entry_date <= ?
        AND fund IN ('unrestricted', 'chapter_restricted')
        AND (
          (chapter_id = 'cambridge' AND category = 'chapter_activity')
          OR (chapter_id = 'durham' AND category = 'chapter_activity')
          OR (chapter_id = 'national' AND category IN ('bank_charges', 'other'))
        )`,
  ).run(
    budgetId,
    financialYearStart(LEGACY_BUDGET_FINANCIAL_YEAR),
    financialYearEnd(LEGACY_BUDGET_FINANCIAL_YEAR),
  );

  const attributed = db.prepare(
    `SELECT COUNT(*) AS count, CAST(COALESCE(SUM(le.amount_pence), 0) AS INTEGER) AS total
       FROM ledger_entries le
       JOIN budget_lines bl ON bl.id = le.budget_line_id
      WHERE bl.budget_id = ?
        AND (
          (bl.chapter_id = 'cambridge' AND bl.category = 'chapter_activity')
          OR (bl.chapter_id = 'durham' AND bl.category = 'chapter_activity')
          OR (bl.chapter_id = 'national' AND bl.category IN ('bank_charges', 'other'))
        )`,
  ).get(budgetId) as { count: number; total: number };
  const decisionAlready = db.prepare(
    `SELECT 1 FROM budget_events
      WHERE budget_id = ? AND kind = 'decision'
        AND detail LIKE 'Attributed % historical operating-cost postings%'
      LIMIT 1`,
  ).get(budgetId);
  if (attributed.count > 0 && decisionAlready === undefined) {
    recordBudgetEvent(
      db,
      budgetId,
      "decision",
      "Treasurer",
      `Attributed ${attributed.count} historical operating-cost postings totalling ${formatPence(Math.abs(attributed.total))} in the sample books by exact financial year, chapter and category. Four zero-plan lines show that the sample FY2025/26 proposal assigned these costs no amount. Internal allocations, reclassifications and charity pass-through payments remain outside operating budget pots.`,
      { amountPence: Math.abs(attributed.total), occurredAt: "2026-08-14T18:10:00.000Z" },
    );
  }
}

const SURPLUS_FUND_DESCRIPTION =
  "Sample: FY2025/26 surplus fund of £380 authorised for ad hoc spending. It is not spent in the sample books, so the annual authority lapses at year end without moving cash.";

function chapterAwardDescription(chapterId: string): string {
  return `${chapterName(chapterId)} FY25/26 national funding award (sample scenario: transferred 30 September 2025).`;
}

const NATIONAL_COST_SEED: readonly { readonly category: string; readonly amountPence: number; readonly description: string }[] = [
  { category: "technology", amountPence: 12_000, description: "Technology." },
  { category: "insurance", amountPence: 0, description: "Insurance." },
  { category: "payment_fees", amountPence: 38_500, description: "Stripe fees." },
  { category: "independent_examination", amountPence: 60_000, description: "Independent Examiner." },
];

const NATIONAL_INCOME_SEED: readonly { readonly category: string; readonly amountPence: number; readonly description: string }[] = [
  { category: "sponsorship_income", amountPence: 65_000, description: "Chapter Sponsor Contributions." },
  { category: "grant_income", amountPence: 0, description: "Grants." },
];

/**
 * Seed the FY2025/26 budget from the (synthetic) budget proposal figures.
 * Refuses to run if the chapter carry-forward figures don't reconcile to
 * £8,121.00 (see `assertChapterCarryForwardTotal`), and refuses to run twice
 * (the 2025/26 budget is unique). Everything is written in one transaction:
 * either the whole budget appears, or none of it does.
 */
export function seedBudgetFromLegacy(db: Db): BudgetWithLines {
  assertChapterCarryForwardTotal(CHAPTER_CARRY_FORWARD_SEED);

  return transact(db, () => {
    if (rawGetBudget(db, LEGACY_BUDGET_FINANCIAL_YEAR) !== undefined) {
      throw new Error(`A budget for ${LEGACY_BUDGET_FINANCIAL_YEAR} already exists; refusing to seed a duplicate.`);
    }

    const budget = insertBudget(
      db,
      LEGACY_BUDGET_FINANCIAL_YEAR,
      "Sample budget: seeded from the synthetic 2025/26 budget proposal during the Phase 1 reconstruction. " +
        "All figures are illustrative; see budget.ts for the reconciliation against the sample " +
        "£14,933.04 FY24/25 closing figure.",
      false,
    );

    for (const line of CHAPTER_CARRY_FORWARD_SEED) {
      addLine(db, budget.id, {
        chapterId: line.chapterId,
        category: "opening_balance",
        kind: "carry_forward",
        amountPence: line.amountPence,
        description: `${chapterName(line.chapterId)} chapter carry-forward into FY2025/26.`,
      });
    }
    addLine(db, budget.id, {
      category: "misc_pending_donation",
      kind: "carry_forward",
      amountPence: MISC_PENDING_DONATION_CARRY_FORWARD_PENCE,
      description:
        "Misc - Pending Donation: not a chapter (see src/domain/chapters.ts), carried here only so the " +
        "£8,121.00 chapter carry-forward total reconciles. The sample books treat it as a designated charity " +
        "liability.",
    });

    for (const cost of NATIONAL_COST_SEED) {
      addLine(db, budget.id, { chapterId: "national", category: cost.category, kind: "cost", amountPence: cost.amountPence, description: cost.description });
    }
    for (const income of NATIONAL_INCOME_SEED) {
      addLine(db, budget.id, { chapterId: "national", category: income.category, kind: "income", amountPence: income.amountPence, description: income.description, ...(income.category === "sponsorship_income" ? { legacyUnassignedSponsor: true } : {}) });
    }

    for (const allocation of [
      { chapterId: "durham", amountPence: 20_000 },
      { chapterId: "edinburgh", amountPence: 24_000 },
      { chapterId: "ucl", amountPence: 20_000 },
      { chapterId: "alumni", amountPence: 8_000 },
    ]) {
      addLine(db, budget.id, {
        chapterId: allocation.chapterId,
        category: "chapter_funding",
        kind: "allocation",
        amountPence: allocation.amountPence,
        description: chapterAwardDescription(allocation.chapterId),
      });
    }
    addLine(db, budget.id, {
      category: "surplus_fund",
      kind: "allocation",
      amountPence: 38_000,
      description: SURPLUS_FUND_DESCRIPTION,
    });

    const seeded = getBudget(db, LEGACY_BUDGET_FINANCIAL_YEAR);
    if (seeded === undefined) throw new Error("Seeding the legacy budget failed unexpectedly.");
    return seeded;
  });
}

/**
 * Make the sample FY2025/26 source budget available as read-only history.
 * This is idempotent and safe at application start. The £380 "Surplus" was
 * budget authority only: it never left National unrestricted funds, so the
 * close records a lapse rather than a fictitious ledger return.
 */
export function bootstrapHistoricalBudget(db: Db): BudgetWithLines {
  return transact(db, () => {
    let budget = getBudget(db, LEGACY_BUDGET_FINANCIAL_YEAR);
    if (budget === undefined) budget = seedBudgetFromLegacy(db);

    // An earlier schema could hold the four sample chapter awards and the £380
    // unallocated remainder as one unscoped £1,100 row. Split that older
    // representation so the historical screen names each chapter's award;
    // this changes presentation only, never the ledger.
    const collapsed = db.prepare(
      `SELECT id FROM budget_lines WHERE budget_id = ? AND category = 'budget_allocation'
        AND kind = 'allocation' AND amount_pence = 110000`,
    ).get(budget.id) as { id: number } | undefined;
    if (collapsed !== undefined) {
      db.prepare(`DELETE FROM budget_lines WHERE id = ?`).run(collapsed.id);
      const insert = db.prepare(
        `INSERT INTO budget_lines (budget_id, chapter_id, category, kind, amount_pence, description)
         VALUES (?, ?, 'chapter_funding', 'allocation', ?, ?)`,
      );
      for (const allocation of [
        { chapterId: "durham", amountPence: 20_000 }, { chapterId: "edinburgh", amountPence: 24_000 },
        { chapterId: "ucl", amountPence: 20_000 }, { chapterId: "alumni", amountPence: 8_000 },
      ]) insert.run(budget.id, allocation.chapterId, allocation.amountPence, chapterAwardDescription(allocation.chapterId));
      budget = getBudget(db, LEGACY_BUDGET_FINANCIAL_YEAR) ?? budget;
    }
    db.prepare(
      `UPDATE budget_lines SET category = 'surplus_fund', description = ?
       WHERE budget_id = ? AND category IN ('unallocated_surplus', 'opportunity_fund')
         AND kind = 'allocation' AND amount_pence = 38000`,
    ).run(SURPLUS_FUND_DESCRIPTION, budget.id);
    budget = getBudget(db, LEGACY_BUDGET_FINANCIAL_YEAR) ?? budget;

    const importedAlready = db.prepare(
      `SELECT 1 FROM budget_events WHERE budget_id = ? AND kind = 'historical_import' LIMIT 1`,
    ).get(budget.id);
    if (importedAlready === undefined) {
      recordBudgetEvent(
        db,
        budget.id,
        "historical_import",
        "Raise Treasury",
        "Sample: FY2025/26 budget imported from the synthetic legacy proposal so past plans remain reviewable in the treasury portal.",
        { occurredAt: "2026-08-14T00:00:00.000Z" },
      );
    }
    // Releases before schema 9 represented the import through createBudget,
    // which emitted a synthetic "draft created now" event. It was not a user
    // action and would put a misleading entry after the historic close.
    db.prepare(
      `DELETE FROM budget_events
        WHERE budget_id = ? AND kind = 'created' AND detail = 'Draft 2025/26 budget created.'`,
    ).run(budget.id);

    const lapseAlready = db.prepare(
      `SELECT 1 FROM budget_events WHERE budget_id = ? AND kind = 'auto_closed' LIMIT 1`,
    ).get(budget.id);
    if (lapseAlready === undefined) {
      recordBudgetEvent(
        db,
        budget.id,
        "auto_closed",
        "Raise Treasury",
        "Sample: FY2025/26 closed after 31 July 2026. In the sample books £380 of chapter-funding budget authority is never allocated, so it lapses automatically. The £380 stays in National unrestricted funds, so no return or bank transaction is created.",
        { amountPence: 38_000, occurredAt: "2026-08-14T00:00:00.000Z" },
      );
    }
    if (budget.status !== "closed") db.prepare(`UPDATE budgets SET status = 'closed' WHERE id = ?`).run(budget.id);

    attributeHistoricalOperatingCosts(db, budget.id);

    // Migration 007 could not attribute the legacy transactions because this
    // imported budget did not exist yet. Repeat the same fail-closed rule now:
    // only one exact year/chapter/category/sign match is accepted.
    db.prepare(
      `UPDATE ledger_entries
          SET budget_line_id = (
            SELECT MIN(bl.id)
              FROM budget_lines bl
             WHERE bl.budget_id = ?
               AND bl.chapter_id = ledger_entries.chapter_id
               AND bl.category = ledger_entries.category
               AND ((bl.kind = 'cost' AND ledger_entries.amount_pence < 0)
                 OR (bl.kind = 'income' AND ledger_entries.amount_pence > 0))
             HAVING COUNT(*) = 1
          )
        WHERE budget_line_id IS NULL
          AND entry_date >= ? AND entry_date <= ?
          AND EXISTS (
            SELECT 1 FROM budget_lines bl
             WHERE bl.budget_id = ?
               AND bl.chapter_id = ledger_entries.chapter_id
               AND bl.category = ledger_entries.category
               AND ((bl.kind = 'cost' AND ledger_entries.amount_pence < 0)
                 OR (bl.kind = 'income' AND ledger_entries.amount_pence > 0))
          )`,
    ).run(
      budget.id,
      financialYearStart(LEGACY_BUDGET_FINANCIAL_YEAR),
      financialYearEnd(LEGACY_BUDGET_FINANCIAL_YEAR),
      budget.id,
    );

    const loaded = getBudget(db, LEGACY_BUDGET_FINANCIAL_YEAR);
    if (loaded === undefined) throw new Error("Historical budget bootstrap failed unexpectedly.");
    return loaded;
  });
}

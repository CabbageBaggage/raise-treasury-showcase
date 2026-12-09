import { describe, test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { openMemoryDb, nowIso, type Db } from "../src/db/index.ts";
import { reconstructedSampleDb } from "./helpers/sample-books.ts";
import { CHAPTERS } from "../src/domain/chapters.ts";
import { seedSettings, setSetting } from "../src/domain/settings.ts";
import { budgetRoutes } from "../src/web/pages/budget.ts";
import type { Ctx } from "../src/web/server.ts";
import {
  createBudget,
  getBudget,
  listBudgets,
  addLine,
  updateLine,
  deleteLine,
  approveBudget,
  budgetVsActual,
  actualPenceForChapterCategory,
  reservesPosition,
  seedBudgetFromLegacy,
  assertChapterCarryForwardTotal,
  CHAPTER_CARRY_FORWARD_SEED,
  CHAPTER_CARRY_FORWARD_EXPECTED_TOTAL_PENCE,
  bootstrapHistoricalBudget,
  closeEndedBudgets,
  createBudgetFromTemplate,
  setChapterAllocations,
  budgetPlanByScope,
  listBudgetEvents,
  unassignedBudgetExpenditure,
  deleteBudget,
  recordTrusteeApproval,
  saveBudgetNarrative,
  budgetNarrative,
} from "../src/domain/budget.ts";

// -------------------------------------------------------------- test setup

function setupDb(): Db {
  const db = openMemoryDb();
  const insertChapter = db.prepare(
    `INSERT INTO chapters (id, name, aliases, status, is_national, notes) VALUES (?, ?, ?, ?, ?, ?)`,
  );
  for (const chapter of CHAPTERS) {
    insertChapter.run(
      chapter.id,
      chapter.name,
      chapter.aliases.join(", "),
      chapter.status,
      chapter.isNational === true ? 1 : 0,
      chapter.notes ?? "",
    );
  }
  seedSettings(db);
  return db;
}

/** A bare-bones ledger row. kind='opening' sidesteps the external/internal CHECKs. */
function insertLedgerEntry(
  db: Db,
  options: { entryDate: string; chapterId: string; fund: string; category: string; amountPence: number; description?: string; budgetLineId?:number },
): number {
  const result=db.prepare(
    `INSERT INTO ledger_entries
       (entry_date, kind, chapter_id, fund, designated_to, amount_pence, category, description,
        bank_transaction_id, transfer_group, source, needs_review, review_note, created_at,budget_line_id)
     VALUES (?, 'opening', ?, ?, NULL, ?, ?, ?, NULL, NULL, 'test', 0, '', ?,?)`,
  ).run(options.entryDate, options.chapterId, options.fund, options.amountPence, options.category, options.description ?? "", nowIso(),options.budgetLineId??null);
  return Number(result.lastInsertRowid);
}

let externalEntrySequence = 0;
function insertExternalLedgerEntry(
  db: Db,
  options: { entryDate: string; chapterId: string; fund: string; category: string; amountPence: number },
): number {
  externalEntrySequence += 1;
  const importId = Number(db.prepare(
    `INSERT INTO imports (kind, filename, sha256, imported_at, row_count, notes)
     VALUES ('coop-bank', 'test.csv', ?, ?, 1, '')`,
  ).run(`budget-test-import-${externalEntrySequence}`, nowIso()).lastInsertRowid);
  const bankId = Number(db.prepare(
    `INSERT INTO bank_transactions
      (import_id, txn_date, payment_type, bank_reference, counterparty, amount_pence, dedupe_key, source_line)
     VALUES (?, ?, 'Standing Order', '', '', ?, ?, 1)`,
  ).run(importId, options.entryDate, options.amountPence, `budget-test-bank-${externalEntrySequence}`).lastInsertRowid);
  return Number(db.prepare(
    `INSERT INTO ledger_entries
      (entry_date, kind, chapter_id, fund, designated_to, amount_pence, category, description,
       bank_transaction_id, transfer_group, source, needs_review, review_note, created_at, budget_line_id)
     VALUES (?, 'external', ?, ?, NULL, ?, ?, 'Test external cost', ?, NULL, 'test', 0, '', ?, NULL)`,
  ).run(options.entryDate, options.chapterId, options.fund, options.amountPence, options.category, bankId, nowIso()).lastInsertRowid);
}

// ------------------------------------------------------------------------ CRUD

describe("budget CRUD", () => {
  let db: Db;
  beforeEach(() => {
    db = setupDb();
  });

  test("createBudget then getBudget round-trips with an empty line list", () => {
    createBudget(db, "2026/27");
    const budget = getBudget(db, "2026/27");
    assert.ok(budget);
    assert.equal(budget?.status, "draft");
    assert.deepEqual(budget?.lines, []);
  });

  test("createBudget refuses a duplicate financial year", () => {
    createBudget(db, "2026/27");
    assert.throws(() => createBudget(db, "2026/27"), /already exists/);
  });

  test("getBudget returns undefined for a year with no budget", () => {
    assert.equal(getBudget(db, "1999/00"), undefined);
  });

  test("addLine, updateLine and deleteLine", () => {
    const budget = createBudget(db, "2026/27");
    const lineId = addLine(db, budget.id, {
      chapterId: "durham",
      category: "chapter_activity",
      kind: "cost",
      amountPence: 10_000,
      description: "Bake sale",
    });

    let loaded = getBudget(db, "2026/27");
    assert.equal(loaded?.lines.length, 1);
    assert.equal(loaded?.lines[0]?.amountPence, 10_000);

    updateLine(db, lineId, { amountPence: 15_000, description: "Bake sale (revised)" });
    loaded = getBudget(db, "2026/27");
    assert.equal(loaded?.lines[0]?.amountPence, 15_000);
    assert.equal(loaded?.lines[0]?.description, "Bake sale (revised)");
    // Untouched fields survive a partial update.
    assert.equal(loaded?.lines[0]?.chapterId, "durham");
    assert.equal(loaded?.lines[0]?.category, "chapter_activity");

    deleteLine(db, lineId);
    loaded = getBudget(db, "2026/27");
    assert.equal(loaded?.lines.length, 0);
  });

  test("a budget line without a chapter is normalised to explicit National scope", () => {
    const budget = createBudget(db, "2026/27");
    addLine(db, budget.id, { category: "unallocated_surplus", kind: "allocation", amountPence: 5_000 });
    const loaded = getBudget(db, "2026/27");
    assert.equal(loaded?.lines[0]?.chapterId, "national");
  });

  test("listBudgets orders newest financial year first", () => {
    createBudget(db, "2024/25");
    createBudget(db, "2026/27");
    createBudget(db, "2025/26");
    assert.deepEqual(
      listBudgets(db).map((b) => b.financialYear),
      ["2026/27", "2025/26", "2024/25"],
    );
  });
});

// -------------------------------------------------------------- approveBudget

describe("approveBudget", () => {
  let db: Db;
  beforeEach(() => {
    db = setupDb();
    createBudget(db, "2026/27");
  });

  test("moves a draft budget to approved and records who", () => {
    const approved = approveBudget(db, "2026/27", "Alex Morgan");
    assert.equal(approved.status, "approved");
    assert.equal(approved.approvedBy, "Alex Morgan");
    assert.ok(approved.approvedOn);
  });

  test("refuses to approve twice", () => {
    approveBudget(db, "2026/27", "Alex Morgan");
    assert.throws(() => approveBudget(db, "2026/27", "Alex Morgan"), /already/);
  });

  test("refuses an empty approver", () => {
    assert.throws(() => approveBudget(db, "2026/27", "   "), /must record who approved/);
  });

  test("refuses to approve a nonexistent budget", () => {
    assert.throws(() => approveBudget(db, "1999/00", "Someone"), /No budget exists/);
  });

  test("approval locks the budget lines and leaves an audit event", () => {
    const budget = getBudget(db, "2026/27");
    assert.ok(budget);
    const lineId = addLine(db, budget.id, { category: "technology", kind: "cost", amountPence: 10_000 });
    approveBudget(db, "2026/27", "Alex Morgan");
    assert.throws(() => updateLine(db, lineId, { amountPence: 20_000 }), /approved and cannot be edited/);
    assert.throws(() => deleteLine(db, lineId), /approved and cannot be edited/);
    assert.throws(() => addLine(db, budget.id, { category: "new", kind: "cost", amountPence: 1 }), /approved and cannot be edited/);
    assert.equal(listBudgetEvents(db, budget.id).some((event) => event.kind === "approved"), true);
  });
});

describe("budget creator and automatic close", () => {
  let db: Db;
  beforeEach(() => {
    db = setupDb();
  });

  test("copies reusable operating lines but excludes carry-forward and the one-off surplus", () => {
    const previous = createBudget(db, "2025/26");
    addLine(db, previous.id, { chapterId: "national", category: "technology", kind: "cost", amountPence: 10_000 });
    addLine(db, previous.id, { chapterId: "national", category: "opening_balance", kind: "carry_forward", amountPence: 50_000 });
    addLine(db, previous.id, { chapterId: "national", category: "surplus_fund", kind: "allocation", amountPence: 50_000 });

    const created = createBudgetFromTemplate(db, "2026/27", "Sam Patel", "2025/26");
    assert.deepEqual(created.lines.map((line) => line.category), ["technology"]);
    assert.match(created.notes, /operating structure/);
    assert.equal(listBudgetEvents(db, created.id).some((event) => /surplus-fund decisions/.test(event.detail)), true);
  });

  test("nets planned costs and allocations against expected income for every scope", () => {
    const budget = createBudget(db, "2026/27");
    addLine(db, budget.id, { chapterId: "national", category: "technology", kind: "cost", amountPence: 10_000 });
    addLine(db, budget.id, { chapterId: "national", category: "grant_income", kind: "income", amountPence: 4_000 });
    addLine(db, budget.id, { chapterId: "durham", category: "chapter_funding", kind: "allocation", amountPence: 25_000 });
    addLine(db, budget.id, { chapterId: "durham", category: "sponsorship_income", kind: "income", amountPence: 5_000 });
    addLine(db, budget.id, { chapterId: "durham", category: "opening_balance", kind: "carry_forward", amountPence: 99_999 });

    assert.deepEqual(budgetPlanByScope(getBudget(db, "2026/27") ?? assert.fail("budget missing")), [
      { chapterId: "national", plannedCostsPence: 10_000, plannedAllocationsPence: 0, expectedIncomePence: 4_000, netPlannedExpenditurePence: 6_000 },
      { chapterId: "durham", plannedCostsPence: 0, plannedAllocationsPence: 25_000, expectedIncomePence: 5_000, netPlannedExpenditurePence: 20_000 },
    ]);
  });

  test("chapter sponsorship cannot be entered nationally, and an unattributed template copy contributes no national income", () => {
    const previous = createBudget(db, "2025/26");
    assert.throws(() => addLine(db, previous.id, { category: "sponsorship_income", kind: "income", amountPence: 70_000 }), /chapter restricted/);
    addLine(db, previous.id, { category: "sponsorship_income", kind: "income", amountPence: 70_000, legacyUnassignedSponsor: true });
    const copied = createBudgetFromTemplate(db, "2026/27", "Treasurer", "2025/26");
    assert.equal(copied.lines.length, 1);
    assert.equal(budgetPlanByScope(copied)[0]?.expectedIncomePence, 0);
    assert.throws(() => recordTrusteeApproval(db, "2026/27", "Treasurer", "2026-09-01", "Board minute 4"), /Assign expected sponsor income/);
    updateLine(db, copied.lines[0]!.id, { chapterId: "durham" });
    assert.equal(budgetPlanByScope(getBudget(db, "2026/27")!)[0]?.expectedIncomePence, 70_000);
  });

  test("manual trustee decision requires date and evidence, records both, then locks the plan", () => {
    createBudget(db, "2026/27");
    assert.throws(() => recordTrusteeApproval(db, "2026/27", "Treasurer", "", "Board minute 4"), /date/);
    assert.throws(() => recordTrusteeApproval(db, "2026/27", "Treasurer", "2026-09-01", ""), /reference/);
    const approved = recordTrusteeApproval(db, "2026/27", "Treasurer", "2026-09-01", "Board minute 4");
    assert.equal(approved.approvedOn, "2026-09-01");
    assert.match(listBudgetEvents(db, approved.id).find((event) => event.kind === "approved")?.detail ?? "", /Board minute 4/);
    assert.throws(() => addLine(db, approved.id, { category: "technology", kind: "cost", amountPence: 100 }), /approved and cannot be edited/);
  });

  test("saving the same plan and context does not append duplicate decisions", () => {
    const budget = createBudget(db, "2026/27");
    setChapterAllocations(db, "2026/27", { durham: 15_000 }, "Treasurer");
    const narrative = { priorities: "Events", assumptions: "Sponsor pledges", risks: "Unconfirmed", treasurerNote: "Keep reserves" };
    assert.equal(saveBudgetNarrative(db, "2026/27", narrative, "Treasurer"), true);
    const before = listBudgetEvents(db, budget.id).length;
    setChapterAllocations(db, "2026/27", { durham: 15_000 }, "Treasurer");
    assert.equal(saveBudgetNarrative(db, "2026/27", narrative, "Treasurer"), false);
    assert.equal(listBudgetEvents(db, budget.id).length, before);
    assert.deepEqual(budgetNarrative(getBudget(db, "2026/27")!), narrative);
  });

  test("saves all chapter funding decisions together without moving cash", () => {
    const budget = createBudget(db, "2026/27");
    const before = (db.prepare(`SELECT COUNT(*) AS count FROM ledger_entries`).get() as { count: number }).count;
    const saved = setChapterAllocations(db, "2026/27", { cambridge: 20_000, durham: 15_000 }, "National Director");

    assert.deepEqual(
      saved.lines.filter((line) => line.category === "chapter_funding").map((line) => [line.chapterId, line.amountPence]),
      [["cambridge", 20_000], ["durham", 15_000]],
    );
    assert.equal((db.prepare(`SELECT COUNT(*) AS count FROM ledger_entries`).get() as { count: number }).count, before);
    assert.match(listBudgetEvents(db, budget.id)[0]?.detail ?? "", /No cash moved/);
  });

  test("replaces chapter funding decisions and refuses negative allocations", () => {
    createBudget(db, "2026/27");
    setChapterAllocations(db, "2026/27", { cambridge: 20_000 }, "Treasurer");
    const replaced = setChapterAllocations(db, "2026/27", { durham: 5_000 }, "Treasurer");
    assert.deepEqual(replaced.lines.filter((line) => line.category === "chapter_funding").map((line) => line.chapterId), ["durham"]);
    assert.throws(() => setChapterAllocations(db, "2026/27", { cambridge: -1 }, "Treasurer"), /zero or a positive/);
  });

  test("automatically closes an ended approved budget, records unused authority, and never moves cash", () => {
    const budget = createBudget(db, "2025/26");
    const lineId = addLine(db, budget.id, { chapterId: "national", category: "technology", kind: "cost", amountPence: 10_000 });
    insertLedgerEntry(db, { entryDate: "2026-01-02", chapterId: "national", fund: "unrestricted", category: "technology", amountPence: -4_000, budgetLineId: lineId });
    approveBudget(db, "2025/26", "Alex Morgan");
    const before = (db.prepare(`SELECT SUM(amount_pence) AS total FROM ledger_entries`).get() as { total: number }).total;

    assert.deepEqual(closeEndedBudgets(db, "2026-08-01"), ["2025/26"]);
    assert.equal(getBudget(db, "2025/26")?.status, "closed");
    const event = listBudgetEvents(db, budget.id).find((candidate) => candidate.kind === "auto_closed");
    assert.equal(event?.amountPence, 6_000);
    assert.match(event?.detail ?? "", /no cash movement/i);
    const after = (db.prepare(`SELECT SUM(amount_pence) AS total FROM ledger_entries`).get() as { total: number }).total;
    assert.equal(after, before);
    assert.deepEqual(closeEndedBudgets(db, "2026-08-02"), [], "a second run is a no-op");
  });

  test("bootstraps FY2025/26 as read-only history and records the £380 lapse once", () => {
    const first = bootstrapHistoricalBudget(db);
    const second = bootstrapHistoricalBudget(db);
    assert.equal(first.status, "closed");
    assert.equal(second.id, first.id);
    assert.equal(listBudgets(db).filter((budget) => budget.financialYear === "2025/26").length, 1);
    const lapses = listBudgetEvents(db, first.id).filter((event) => event.kind === "auto_closed");
    assert.equal(lapses.length, 1);
    assert.equal(lapses[0]?.amountPence, 38_000);
    assert.match(lapses[0]?.detail ?? "", /stays in National unrestricted funds/);
    assert.match(lapses[0]?.detail ?? "", /^Sample: /, "the seeded close event must identify itself as sample data");
    assert.equal(second.lines.some((line) => line.category === "surplus_fund" && line.amountPence === 38_000), true);
    assert.equal(second.lines.some((line) => line.category === "unallocated_surplus" || line.category === "opportunity_fund"), false);
    assert.deepEqual(
      second.lines
        .filter((line) => line.kind === "cost" && line.amountPence === 0 && /not budgeted/i.test(line.description))
        .map((line) => `${line.chapterId}:${line.category}`)
        .sort(),
      ["cambridge:chapter_activity", "durham:chapter_activity", "national:bank_charges", "national:other"],
    );
  });

  test("normalises either historic surplus category without moving the ledger", () => {
    for (const oldCategory of ["unallocated_surplus", "opportunity_fund"]) {
      const legacyDb = setupDb();
      const budget = createBudget(legacyDb, "2025/26");
      addLine(legacyDb, budget.id, { category: oldCategory, kind: "allocation", amountPence: 38_000 });
      const ledgerBefore = (legacyDb.prepare("SELECT COUNT(*) AS count FROM ledger_entries").get() as { count: number }).count;
      const bootstrapped = bootstrapHistoricalBudget(legacyDb);
      assert.equal(bootstrapped.lines.some((line) => line.category === "surplus_fund"), true);
      assert.equal(bootstrapped.lines.some((line) => line.category === oldCategory), false);
      assert.equal((legacyDb.prepare("SELECT COUNT(*) AS count FROM ledger_entries").get() as { count: number }).count, ledgerBefore);
    }
  });
});

// -------------------------------------------------------------- budgetVsActual

describe("budgetVsActual — actuals are derived, never stored", () => {
  let db: Db;
  beforeEach(() => {
    db = setupDb();
  });

  test("actual reflects ledger_entries summed live, and updates when the ledger changes", () => {
    const budget = createBudget(db, "2026/27");
    const lineId=addLine(db, budget.id, { chapterId: "durham", category: "chapter_activity", kind: "cost", amountPence: 10_000 });

    // Nothing posted yet: actual is 0, full budgeted amount shows as variance.
    let rows = budgetVsActual(db, "2026/27");
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.budgetedPence, -10_000); // cost, sign-normalised to an outflow
    assert.equal(rows[0]?.actualPence, 0);
    assert.equal(rows[0]?.variancePence, 10_000);

    insertLedgerEntry(db, {
      entryDate: "2026-09-01",
      chapterId: "durham",
      fund: "chapter_restricted",
      category: "chapter_activity",
      amountPence: -7_500,
      budgetLineId:lineId,
    });

    rows = budgetVsActual(db, "2026/27");
    assert.equal(rows[0]?.actualPence, -7_500);
    assert.equal(rows[0]?.variancePence, -7_500 - -10_000);

    // Post more spend against the same line, with no change to the budget
    // itself — proves the figure is recomputed, not cached anywhere.
    insertLedgerEntry(db, {
      entryDate: "2026-09-15",
      chapterId: "durham",
      fund: "chapter_restricted",
      category: "chapter_activity",
      amountPence: -2_000,
      budgetLineId:lineId,
    });
    rows = budgetVsActual(db, "2026/27");
    assert.equal(rows[0]?.actualPence, -9_500);
  });

  test("only entries within the financial year window count", () => {
    const budget = createBudget(db, "2026/27");
    const lineId=addLine(db, budget.id, { chapterId: "durham", category: "chapter_activity", kind: "cost", amountPence: 1_000 });

    insertLedgerEntry(db, { entryDate: "2025-07-31", chapterId: "durham", fund: "chapter_restricted", category: "chapter_activity", amountPence: -500,budgetLineId:lineId }); // before FY26/27
    insertLedgerEntry(db, { entryDate: "2026-08-01", chapterId: "durham", fund: "chapter_restricted", category: "chapter_activity", amountPence: -300,budgetLineId:lineId }); // in range
    insertLedgerEntry(db, { entryDate: "2027-08-01", chapterId: "durham", fund: "chapter_restricted", category: "chapter_activity", amountPence: -900,budgetLineId:lineId }); // after FY26/27

    const rows = budgetVsActual(db, "2026/27");
    assert.equal(rows[0]?.actualPence, -300);
  });

  test("an unscoped line always reports zero actual, disclosing the gap rather than guessing", () => {
    const budget = createBudget(db, "2026/27");
    addLine(db, budget.id, { category: "unallocated_surplus", kind: "allocation", amountPence: 50_000 });
    const rows = budgetVsActual(db, "2026/27");
    assert.equal(rows[0]?.actualPence, 0);
    assert.equal(rows[0]?.variancePence, -50_000);
  });

  test("throws for a financial year with no budget", () => {
    assert.throws(() => budgetVsActual(db, "1999/00"), /No budget exists/);
  });

  test("the needs-a-pot queue excludes internal movements and charity pass-through", () => {
    const operatingId = insertExternalLedgerEntry(db, {
      entryDate: "2026-01-01",
      chapterId: "durham",
      fund: "chapter_restricted",
      category: "chapter_activity",
      amountPence: -1_000,
    });
    db.prepare(
      `INSERT INTO ledger_entries
        (entry_date, kind, chapter_id, fund, amount_pence, category, description,
         transfer_group, source, needs_review, review_note, created_at, budget_line_id)
       VALUES ('2026-01-02', 'internal', 'national', 'unrestricted', -2000, 'other',
               'Internal movement', 'TRF-BUDGET-QUEUE-TEST', 'test', 0, '', ?, NULL)`,
    ).run(nowIso());
    insertExternalLedgerEntry(db, {
      entryDate: "2026-01-03",
      chapterId: "national",
      fund: "amf_pass_through",
      category: "amf_transfer",
      amountPence: -3_000,
    });
    insertExternalLedgerEntry(db, {
      entryDate: "2026-01-04",
      chapterId: "national",
      fund: "unrestricted",
      category: "budget_allocation",
      amountPence: -4_000,
    });

    assert.deepEqual(unassignedBudgetExpenditure(db, "2025/26").map((entry) => entry.id), [operatingId]);
  });

  test("a zero-plan historical cost is presented as Not budgeted, never 100% over budget", () => {
    const budget = createBudget(db, "2026/27");
    const lineId = addLine(db, budget.id, {
      chapterId: "durham",
      category: "chapter_activity",
      kind: "cost",
      amountPence: 0,
      description: "Durham chapter activity — not budgeted.",
    });
    insertLedgerEntry(db, {
      entryDate: "2026-09-01",
      chapterId: "durham",
      fund: "chapter_restricted",
      category: "chapter_activity",
      amountPence: -7_500,
      budgetLineId: lineId,
    });
    const route = budgetRoutes.find((candidate) => candidate.method === "GET" && candidate.path === "/budget/:year");
    assert.ok(route);
    let html = "";
    route.handle({
      db,
      params: { year: "2026/27" },
      html(markup: string) { html = markup; },
    } as unknown as Ctx);

    assert.match(html, /Not budgeted/);
    assert.match(html, /Actual cost recorded; no amount was set in the original budget/);
    assert.doesNotMatch(html, /100% of £0\.00 used/);
    assert.doesNotMatch(html, /<span class="pill bad">Over budget<\/span>/);
  });
});

// ------------------------------- budgetVsActual against the reconstructed sample books

describe("actualPenceForChapterCategory — against the reconstructed sample ledger (examples/)", () => {
  test("matches an independently-computed SUM over the same rows (proves it's derived, not stored)", () => {
    const db = reconstructedSampleDb();

    const chapterId = "cambridge";
    const category = "chapter_activity";
    const financialYear = "2025/26";

    const expected = db
      .prepare(
        `SELECT CAST(COALESCE(SUM(amount_pence), 0) AS INTEGER) AS total
         FROM ledger_entries
         WHERE chapter_id = ? AND category = ? AND entry_date >= '2025-08-01' AND entry_date <= '2026-07-31'`,
      )
      .get(chapterId, category) as { total: number };

    const actual = actualPenceForChapterCategory(db, chapterId, category, financialYear);
    assert.equal(actual, expected.total);
    // The 18 sample Cambridge reimbursements, summed by hand from examples/sample-coop-bank.csv.
    assert.equal(actual, -90_967);
  });
});

// ---------------------------------------------------------------- reserves

describe("reservesPosition", () => {
  let db: Db;
  beforeEach(() => {
    db = setupDb();
  });

  test("reports BOTH the stated totals and the component sums when the derive switch is off", () => {
    const position = reservesPosition(db);
    assert.equal(position.derivesFromComponents, false);

    // Stated: £1,600 / £500.
    assert.equal(position.statedTargetPence, 160_000);
    assert.equal(position.statedMinimumPence, 50_000);

    // Components: £2,800 / £850 — always present too, even though the
    // switch is off, so the contradiction is visible rather than hidden.
    assert.equal(position.componentTargetTotalPence, 280_000);
    assert.equal(position.componentMinimumTotalPence, 85_000);
    assert.equal(position.componentsContradictStated, true);

    // With the switch off, the figure "in force" is the stated one.
    assert.equal(position.targetPence, 160_000);
    assert.equal(position.minimumPence, 50_000);
  });

  test("flipping reserves.derive_total_from_components switches which figure is in force, without hiding the other", () => {
    setSetting(db, "reserves.derive_total_from_components", "true");
    const position = reservesPosition(db);
    assert.equal(position.derivesFromComponents, true);
    assert.equal(position.targetPence, 280_000);
    assert.equal(position.minimumPence, 85_000);
    // The stated figures are still reported, not swallowed by the switch.
    assert.equal(position.statedTargetPence, 160_000);
    assert.equal(position.statedMinimumPence, 50_000);
  });

  test("current unrestricted is read from the ledger's unrestricted fund", () => {
    insertLedgerEntry(db, { entryDate: "2025-08-01", chapterId: "national", fund: "unrestricted", category: "opening_balance", amountPence: 200_000 });
    const position = reservesPosition(db);
    assert.equal(position.currentUnrestrictedPence, 200_000);
    assert.equal(position.aboveTarget, true); // 200,000 >= 160,000
    assert.equal(position.aboveMinimum, true);
  });

  test("below the minimum is reported honestly", () => {
    insertLedgerEntry(db, { entryDate: "2025-08-01", chapterId: "national", fund: "unrestricted", category: "opening_balance", amountPence: 10_000 });
    const position = reservesPosition(db);
    assert.equal(position.aboveTarget, false);
    assert.equal(position.aboveMinimum, false);
  });
});

// ---------------------------------------------------------- seedBudgetFromLegacy

describe("seedBudgetFromLegacy", () => {
  let db: Db;
  beforeEach(() => {
    db = setupDb();
  });

  test("the seed data sums to exactly £8,121.00", () => {
    assert.doesNotThrow(() => assertChapterCarryForwardTotal(CHAPTER_CARRY_FORWARD_SEED));
    const chapterOnlySum = CHAPTER_CARRY_FORWARD_SEED.reduce((sum, line) => sum + line.amountPence, 0);
    assert.equal(chapterOnlySum, 804_100); // the 13 chapters alone
    assert.equal(CHAPTER_CARRY_FORWARD_EXPECTED_TOTAL_PENCE, 812_100); // + the £80 Misc - Pending Donation line
  });

  test("refuses a tampered figure", () => {
    const tampered = CHAPTER_CARRY_FORWARD_SEED.map((line, index) =>
      index === 0 ? { ...line, amountPence: line.amountPence + 1 } : line,
    );
    assert.throws(() => assertChapterCarryForwardTotal(tampered), /8,121\.00|Refusing to seed/);
  });

  test("seeds a budget whose carry-forward lines sum to £8,121.00", () => {
    const budget = seedBudgetFromLegacy(db);
    assert.equal(budget.financialYear, "2025/26");
    assert.equal(budget.status, "draft");

    const carryForwardTotal = budget.lines
      .filter((line) => line.kind === "carry_forward")
      .reduce((sum, line) => sum + line.amountPence, 0);
    assert.equal(carryForwardTotal, CHAPTER_CARRY_FORWARD_EXPECTED_TOTAL_PENCE);

    // Spot-check a couple of the well-known figures.
    const cambridge = budget.lines.find((line) => line.chapterId === "cambridge" && line.kind === "carry_forward");
    assert.equal(cambridge?.amountPence, 702_318);
    const nationalCosts = budget.lines.filter((line) => line.chapterId === "national" && line.kind === "cost");
    assert.equal(
      nationalCosts.reduce((sum, line) => sum + line.amountPence, 0),
      110_500, // £1,105 total national costs
    );
  });

  test("refuses to seed a second time", () => {
    seedBudgetFromLegacy(db);
    assert.throws(() => seedBudgetFromLegacy(db), /already exists/);
  });

  test("a failed seed leaves no partial budget behind (all-or-nothing)", () => {
    seedBudgetFromLegacy(db); // first one succeeds
    try {
      seedBudgetFromLegacy(db); // second one throws
    } catch {
      // expected
    }
    const budgets = listBudgets(db).filter((b) => b.financialYear === "2025/26");
    assert.equal(budgets.length, 1); // not zero, not duplicated
  });
});

// A draft budget created to try the page out had no way off the year switcher
// before this: create was the only direction of travel.
describe("deleteBudget", () => {
  let db: Db;
  beforeEach(() => {
    db = setupDb();
  });

  test("discards a draft and everything belonging to it", () => {
    const budget = createBudget(db, "2026/27");
    addLine(db, budget.id, { chapterId: "durham", category: "chapter_activity", kind: "cost", amountPence: -25_000 });
    addLine(db, budget.id, { category: "technology", kind: "cost", amountPence: -10_000 });
    assert.equal(listBudgetEvents(db, budget.id).length, 1);

    const deleted = deleteBudget(db, "2026/27");

    assert.equal(deleted.financialYear, "2026/27");
    assert.equal(getBudget(db, "2026/27"), undefined);
    assert.equal(listBudgets(db).filter((b) => b.financialYear === "2026/27").length, 0);
    assert.equal(listBudgetEvents(db, budget.id).length, 0, "budget events must not outlive the budget");
    const orphanLines = db.prepare("SELECT COUNT(*) AS count FROM budget_lines WHERE budget_id = ?").get(budget.id) as { count: number };
    assert.equal(orphanLines.count, 0, "budget lines must not outlive the budget");
  });

  test("the year is free to use again afterwards", () => {
    createBudget(db, "2026/27");
    deleteBudget(db, "2026/27");
    const recreated = createBudget(db, "2026/27");
    assert.equal(recreated.status, "draft");
  });

  test("refuses an approved or closed budget — those are financial records", () => {
    createBudget(db, "2026/27");
    approveBudget(db, "2026/27", "Sam Patel");
    assert.throws(() => deleteBudget(db, "2026/27"), /approved, so it cannot be deleted/);
    assert.notEqual(getBudget(db, "2026/27"), undefined);

    db.prepare("UPDATE budgets SET status = 'closed' WHERE financial_year = ?").run("2026/27");
    assert.throws(() => deleteBudget(db, "2026/27"), /closed, so it cannot be deleted/);
    assert.notEqual(getBudget(db, "2026/27"), undefined);
  });

  test("refuses a draft that real spending is already attributed to, and detaches nothing", () => {
    const budget = createBudget(db, "2026/27");
    const lineId = addLine(db, budget.id, { chapterId: "durham", category: "chapter_activity", kind: "cost", amountPence: -25_000 });
    insertLedgerEntry(db, {
      entryDate: "2026-09-01",
      chapterId: "durham",
      fund: "chapter_restricted",
      category: "chapter_activity",
      amountPence: -4_000,
      budgetLineId: lineId,
    });

    assert.throws(() => deleteBudget(db, "2026/27"), /1 ledger entry is attributed/);
    assert.notEqual(getBudget(db, "2026/27"), undefined);
    const stillAttributed = db
      .prepare("SELECT COUNT(*) AS count FROM ledger_entries WHERE budget_line_id = ?")
      .get(lineId) as { count: number };
    assert.equal(stillAttributed.count, 1, "a refused delete must leave the attribution alone");
  });

  test("refuses a year that has no budget", () => {
    assert.throws(() => deleteBudget(db, "2030/31"), /No budget exists/);
  });
});

describe("POST /budget/delete", () => {
  let db: Db;
  beforeEach(() => {
    db = setupDb();
  });

  async function post(form: Record<string, string>): Promise<{ html: string; redirected: string | undefined }> {
    const route = budgetRoutes.find((candidate) => candidate.method === "POST" && candidate.path === "/budget/delete");
    assert.ok(route, "the discard route must be registered");
    let html = "";
    let redirected: string | undefined;
    await route.handle({
      db,
      actor: "Sam Patel",
      params: {},
      query: new URLSearchParams(),
      form: async () => form,
      html(markup: string) { html = markup; },
      redirect(target: string) { redirected = target; },
    } as unknown as Ctx);
    return { html, redirected };
  }

  test("deletes the draft and confirms it on the way back", async () => {
    createBudget(db, "2026/27");
    const { redirected } = await post({ financialYear: "2026/27", confirmYear: "2026/27" });
    assert.equal(getBudget(db, "2026/27"), undefined);
    assert.equal(redirected, "/budget?discarded=2026%2F27");
  });

  test("a mistyped confirmation deletes nothing and says why", async () => {
    createBudget(db, "2026/27");
    const { html } = await post({ financialYear: "2026/27", confirmYear: "2026/28" });
    assert.notEqual(getBudget(db, "2026/27"), undefined, "the draft must survive a mistyped confirmation");
    assert.match(html, /Nothing was deleted/);
  });

  test("an empty confirmation deletes nothing", async () => {
    createBudget(db, "2026/27");
    await post({ financialYear: "2026/27", confirmYear: "" });
    assert.notEqual(getBudget(db, "2026/27"), undefined);
  });
});

test("draft trustee view keeps unassigned sponsorship out of cash and displays opening chapter funds", () => {
  const db = setupDb();
  const prior = createBudget(db, "2025/26");
  addLine(db, prior.id, { chapterId: "national", category: "sponsorship_income", kind: "income", amountPence: 70_000, legacyUnassignedSponsor: true });
  createBudgetFromTemplate(db, "2026/27", "Treasurer", "2025/26");
  insertLedgerEntry(db, { entryDate: "2026-07-31", chapterId: "durham", fund: "chapter_restricted", category: "opening", amountPence: 33_299 });
  insertLedgerEntry(db, { entryDate: "2026-07-31", chapterId: "national", fund: "unrestricted", category: "opening", amountPence: 759_821 });
  insertLedgerEntry(db, { entryDate: "2026-09-01", chapterId: "national", fund: "unrestricted", category: "activity", amountPence: -10_000 });
  let html = "";
  const route = budgetRoutes.find((candidate) => candidate.method === "GET" && candidate.path === "/budget/:year");
  assert.ok(route);
  route.handle({ db, params: { year: "2026/27" }, query: new URLSearchParams(), role: "treasurer", actor: "Treasurer", html(markup: string) { html = markup; } } as unknown as Ctx);
  assert.match(html, /sponsorship needs a chapter/);
  assert.match(html, /Planned year-end cash/);
  assert.match(html, /£7,598\.21/);
  assert.match(html, /£7,498\.21/);
  assert.match(html, /£332\.99/);
  assert.match(html, /Download trustee budget \(.xlsx\)/);
  assert.match(html, /Trustee decision date/);
  assert.doesNotMatch(html, /£8,298\.21/);
});

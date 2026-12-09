import type { Db } from "../../db/index.ts";
import type { Route } from "../server.ts";
import { banner, esc, layout, money, table, TREASURER_NAV } from "../html.ts";
import { financialYearOf, formatUkDate } from "../../core/dates.ts";
import { chapterNameFromDb } from "../../domain/chapters.ts";
import { FUND_LABELS, isLiability, type Fund } from "../../domain/funds.ts";
import { getIntegerSetting, getPenceSetting } from "../../domain/settings.ts";
import { chapterBalances, fundBalances, ledgerTotal, liabilityTotal, runIntegrityChecks, spendableTotal } from "../../domain/balances.ts";
import { budgetVsActual, getBudget } from "../../domain/budget.ts";
import { spendingSnapshot } from "./spending.ts";

/**
 * The overview page — what Bill opens first. The integrity banner is the
 * single most important thing here: if it is red, nothing else on the site
 * can be trusted until it is green again.
 *
 * Everything under "Needs you" is queried directly against the schema
 * (payment_requests / bank_transactions / ledger_entries / open_items)
 * rather than through src/domain/requests.ts, so the dashboard stays a cheap
 * read-only view.
 */

type ActionCounts = {
  readonly awaitingAction: number;
};

type ApprovedUnpaid = {
  readonly id: number;
  readonly ref: string;
  readonly chapterId: string;
  readonly requesterName: string;
  readonly amountPence: number;
  readonly approvedAt: string;
};

type UnpostedBankRow = {
  readonly id: number;
  readonly txnDate: string;
  readonly counterparty: string;
  readonly amountPence: number;
};

type ReviewEntry = {
  readonly id: number;
  readonly entryDate: string;
  readonly chapterId: string;
  readonly description: string;
  readonly reviewNote: string;
  readonly amountPence: number;
};

type OpenItemRow = {
  readonly ref: string;
  readonly title: string;
  readonly detail: string;
  readonly amountPence: number | null;
};

function actionCounts(db: Db): ActionCounts {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count FROM payment_requests WHERE status IN ('submitted', 'under_review', 'approved')`,
    )
    .get() as { count: number };
  return { awaitingAction: row.count };
}

function approvedUnpaid(db: Db, olderThanDays: number): ApprovedUnpaid[] {
  return db
    .prepare(
      `SELECT id, ref, chapter_id AS chapterId, requester_name AS requesterName,
              amount_pence AS amountPence, approved_at AS approvedAt
       FROM payment_requests
       WHERE status = 'approved'
         AND approved_at IS NOT NULL
         AND julianday('now') - julianday(approved_at) >= ?
       ORDER BY approved_at`,
    )
    .all(olderThanDays) as unknown as ApprovedUnpaid[];
}

function unpostedBankRows(db: Db): UnpostedBankRow[] {
  return db
    .prepare(
      `SELECT b.id AS id, b.txn_date AS txnDate, b.counterparty AS counterparty, b.amount_pence AS amountPence
       FROM bank_transactions b
       WHERE NOT EXISTS (SELECT 1 FROM ledger_entries l WHERE l.bank_transaction_id = b.id)
       ORDER BY b.txn_date DESC`,
    )
    .all() as unknown as UnpostedBankRow[];
}

function entriesNeedingReview(db: Db): ReviewEntry[] {
  return db
    .prepare(
      `SELECT id, entry_date AS entryDate, chapter_id AS chapterId, description,
              review_note AS reviewNote, amount_pence AS amountPence
       FROM ledger_entries WHERE needs_review = 1 ORDER BY entry_date`,
    )
    .all() as unknown as ReviewEntry[];
}

function openOpenItems(db: Db): OpenItemRow[] {
  return db
    .prepare(
      `SELECT ref, title, detail, amount_pence AS amountPence
       FROM open_items WHERE status = 'open' ORDER BY ref`,
    )
    .all() as unknown as OpenItemRow[];
}

function integrityBanner(db: Db): string {
  const opening = getPenceSetting(db, "opening.balance_pence");
  const checks = runIntegrityChecks(db, opening);
  const failing = checks.filter((check) => !check.passed);

  if (failing.length === 0) {
    return "";
  }

  return banner(
    "bad",
    `<p><strong>Financial checks need attention.</strong> Pause ledger work until this is resolved.</p>
     <p><a href="/reports/diagnostics">Open Diagnostics</a></p>`,
  );
}

function needsYouSection(db: Db): string {
  const unposted = unpostedBankRows(db);
  const review = entriesNeedingReview(db);
  const open = openOpenItems(db);

  const submitted = db.prepare(`SELECT COUNT(*) AS count FROM payment_requests WHERE status IN ('submitted','under_review')`).get() as { count: number };
  const approved = db.prepare(`SELECT COUNT(*) AS count FROM payment_requests WHERE status = 'approved'`).get() as { count: number };
  const incoming = db.prepare(`SELECT COUNT(*) AS count FROM chapter_cases WHERE kind='incoming_payment' AND status IN ('sent','reviewing','waiting_for_payment','more_information_needed')`).get() as { count:number };
  const questions = db.prepare(`SELECT COUNT(*) AS count FROM chapter_cases WHERE kind='question' AND status IN ('sent','in_progress')`).get() as { count:number };
  const parts: string[] = ["<h2>To do</h2>"];

  const total = submitted.count + approved.count + unposted.length + incoming.count + questions.count + review.length + open.length;
  if (total === 0) {
    parts.push(`<p class="empty">Nothing needs your attention right now.</p>`);
    return parts.join("");
  }

  parts.push(`<div class="task-list">
    <a class="task-row" href="/requests?status=submitted"><span><strong>Reimbursements to review</strong><br><small>Check the receipt and decide the next step.</small></span><span class="task-count">${submitted.count}</span></a>
    <a class="task-row" href="/requests?status=approved"><span><strong>Approved payments to make</strong><br><small>Pay these from the bank and record the reference.</small></span><span class="task-count">${approved.count}</span></a>
    <a class="task-row" href="/bank?status=unposted"><span><strong>Bank transactions to match</strong><br><small>Explain new activity against the ledger.</small></span><span class="task-count">${unposted.length}</span></a>
    <a class="task-row" href="/money/submissions"><span><strong>Incoming-payment notices</strong><br><small>Match notices when money reaches the bank.</small></span><span class="task-count">${incoming.count}</span></a>
    <a class="task-row" href="/money/submissions"><span><strong>Chapter questions</strong><br><small>Reply to finance questions from leaders.</small></span><span class="task-count">${questions.count}</span></a>
    ${review.length === 0 ? "" : `<a class="task-row" href="/ledger?needs_review=1"><span><strong>Entries to review</strong></span><span class="task-count">${review.length}</span></a>`}
    ${open.length === 0 ? "" : `<a class="task-row" href="/more"><span><strong>Open finance items</strong></span><span class="task-count">${open.length}</span></a>`}
  </div>`);

  return parts.join("");
}

function recentActivitySection(db: Db): string {
  const rows = db.prepare(
    `SELECT entry_date AS entryDate, chapter_id AS chapterId, description, amount_pence AS amountPence
       FROM ledger_entries ORDER BY entry_date DESC, id DESC LIMIT 5`,
  ).all() as unknown as Array<{ entryDate: string; chapterId: string; description: string; amountPence: number }>;
  return `<h2>Recent activity</h2>${rows.length === 0 ? `<p class="empty">No activity yet.</p>` : `<div class="task-list">${rows.map((row) => `<div class="task-row"><span><strong>${esc(row.description)}</strong><br><small>${esc(formatUkDate(row.entryDate))} · ${esc(chapterNameFromDb(db, row.chapterId))}</small></span><span>${money(row.amountPence)}</span></div>`).join("")}</div>`}<p><a href="/ledger">See all activity &rarr;</a></p>`;
}

/**
 * "How much has each chapter got, and how much have we got altogether" — the
 * question a National Treasurer asks first and, until this section existed,
 * could only answer by reading the per-chapter cell on the Chapters admin
 * table one row at a time. Liabilities are shown in their own column rather
 * than folded into a single figure, because AMF pass-through money sitting in
 * the account is never a chapter's to spend.
 */
function chapterBalancesSection(db: Db): string {
  const balances = chapterBalances(db);
  if (balances.length === 0) return "";

  const chapters = new Map(
    (db.prepare("SELECT id, name, is_national AS isNational FROM chapters").all() as unknown as Array<{
      id: string; name: string; isNational: number;
    }>).map((row) => [row.id, row]),
  );

  const byChapter = new Map<string, { spendable: number; liability: number }>();
  for (const balance of balances) {
    const row = byChapter.get(balance.chapterId) ?? { spendable: 0, liability: 0 };
    if (isLiability(balance.fund)) row.liability += balance.balancePence;
    else row.spendable += balance.balancePence;
    byChapter.set(balance.chapterId, row);
  }

  // National first, then chapters alphabetically — the order the Treasurer reads.
  const ordered = [...byChapter.entries()].sort(([leftId], [rightId]) => {
    const left = chapters.get(leftId);
    const right = chapters.get(rightId);
    const leftRank = left?.isNational === 1 ? 0 : 1;
    const rightRank = right?.isNational === 1 ? 0 : 1;
    if (leftRank !== rightRank) return leftRank - rightRank;
    return (left?.name ?? leftId).localeCompare(right?.name ?? rightId);
  });

  const totals = ordered.reduce(
    (sum, [, row]) => ({ spendable: sum.spendable + row.spendable, liability: sum.liability + row.liability }),
    { spendable: 0, liability: 0 },
  );

  const dash = `<span class="muted">&mdash;</span>`;
  const rows: string[][] = ordered.map(([chapterId, row]) => [
    `<a class="chapter-balance-link" href="/money?chapter=${encodeURIComponent(chapterId)}">${esc(chapters.get(chapterId)?.name ?? chapterId)} <span aria-hidden="true">&rarr;</span></a>`,
    money(row.spendable),
    row.liability === 0 ? dash : money(row.liability),
    money(row.spendable + row.liability),
  ]);
  rows.push([
    `<strong>All of Raise</strong>`,
    `<strong>${money(totals.spendable)}</strong>`,
    totals.liability === 0 ? dash : `<strong>${money(totals.liability)}</strong>`,
    `<strong>${money(totals.spendable + totals.liability)}</strong>`,
  ]);

  return `
    <div class="section-head"><h2>Where the money sits</h2><a href="/chapters">Manage chapters &rarr;</a></div>
    <p class="muted">Live from the ledger. Open any chapter to see its opening position, every movement, and the balance after each one. Money held for onward payment is owed to AMF or another charity and is never a chapter&rsquo;s to spend.</p>
    ${table(["Chapter", "Available to spend", "Held for onward payment", "Total"], rows)}
  `;
}

function fundBalancesSection(db: Db): string {
  const balances = fundBalances(db);
  return `
    <h2>Fund balances</h2>
    ${table(
      ["Fund", "Type", "Balance"],
      balances.map((balance) => [
        esc(FUND_LABELS[balance.fund as Fund] ?? balance.fund),
        isLiability(balance.fund)
          ? `<span class="pill warn">Liability — owed onward</span>`
          : `<span class="pill ok">Spendable</span>`,
        money(balance.balancePence),
      ]),
    )}
  `;
}

function dashboardBody(db: Db): string {
  const liability = liabilityTotal(db);
  const lastBank = db.prepare(`SELECT MAX(txn_date) AS date FROM bank_transactions`).get() as { date: string | null };
  const financialYear = financialYearOf(new Date().toISOString().slice(0, 10));
  const currentBudget = getBudget(db, financialYear);
  const budgetRows = currentBudget === undefined ? [] : budgetVsActual(db, financialYear).filter((row) => row.kind === "cost");
  const budgeted = budgetRows.reduce((sum, row) => sum + Math.abs(row.budgetedPence), 0);
  const spent = budgetRows.reduce((sum, row) => sum + Math.abs(Math.min(0, row.actualPence)), 0);

  return `
    ${integrityBanner(db)}

    ${needsYouSection(db)}

    ${spendingSnapshot(db)}

    <h2>Current position</h2>
    <div class="cards">
      <div class="card">
        <div class="label">Bank balance</div>
        <div class="value">${money(ledgerTotal(db))}</div>
        <div class="note">${lastBank.date === null ? "No bank statement imported yet" : `As at ${esc(formatUkDate(lastBank.date))}`}</div>
      </div>
      <div class="card">
        <div class="label">Money available to spend</div>
        <div class="value">${money(spendableTotal(db))}</div>
      </div>
      <div class="card">
        <div class="label">${esc(financialYear)} expenditure</div>
        <div class="value">${currentBudget === undefined ? "Not set up" : `${money(spent)} <small>of ${money(budgeted)}</small>`}</div>
        <div class="note"><a href="/budget">Open budget</a></div>
      </div>
      ${liability === 0 ? "" : `<div class="card"><div class="label">Held for onward payment</div><div class="value">${money(liability)}</div></div>`}
    </div>

    ${chapterBalancesSection(db)}

    ${fundBalancesSection(db)}

    <p><a href="/reports">Detailed balances and reports &rarr;</a></p>

    ${recentActivitySection(db)}
  `;
}

export const dashboardRoutes: readonly Route[] = [
  {
    method: "GET",
    path: "/",
    access: "treasurer",
    handle(ctx) {
      ctx.html(
        layout({
          title: "Overview",
          nav: TREASURER_NAV,
          active: "/",
          body: dashboardBody(ctx.db),
        }),
      );
    },
  },
];

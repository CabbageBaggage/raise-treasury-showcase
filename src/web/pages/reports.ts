import { existsSync, readFileSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import type { Ctx, Route } from "../server.ts";
import { banner, esc, layout, table, TREASURER_NAV } from "../html.ts";
import { formatPence } from "../../core/money.ts";
import { loadStripePayments } from "../../stripe/import.ts";
import { reconcileDrive, type ReconciliationCheck, type ReconciliationStatus } from "../../reports/drive-reconciliation.ts";
import {
  accountsNotesCsv,
  accountsSummaryCsv,
  allTransactionsCsv,
  buildAccountsReport,
  defaultFinancialYear,
  formattedAccountsCsv,
} from "../../reports/accounts.ts";
import { donationsTotalsCsv, donationsTotalsRows } from "../../reports/donations-totals.ts";
import { examinerPackCsv, examinerPackRows } from "../../reports/examiner-pack.ts";
import { ejectToCsv } from "../../reports/eject.ts";
import { writeCsvText } from "../../reports/csv-writer.ts";
import { runIntegrityChecks } from "../../domain/balances.ts";
import { getPenceSetting } from "../../domain/settings.ts";
import { operationState } from "../../ops/scheduler.ts";
import { parseMultipart } from "../../receipts/multipart.ts";
import { formatUkDateTime } from "../../core/dates.ts";
import { importPlatformDonationsCsv } from "../../platform/import.ts";
import { resolveDriveReviewIfReconciled } from "../../domain/drive-review.ts";
import { transact } from "../../db/index.ts";
import {
  MAX_NOTIFICATION_DELIVERY_ATTEMPTS,
  nextNotificationAttemptAt,
  pendingNotifications,
  retryNotification,
} from "../../domain/notifications.ts";

/**
 * The reports index: every Phase 3 report in one place, generated on request
 * (never re-keyed, never stale), plus the 2026 drive reconciliation shown
 * directly on the page rather than requiring a download to read it.
 *
 * Every "download" route below both writes its file under out/ (already
 * gitignored — the "generate" half of "generate and download") and streams
 * the identical content straight back as the HTTP response, so one click
 * does both.
 */

const OUT_DIR = "out/reports";
const EJECT_DIR = "out/eject";

export const reportsRoutes: readonly Route[] = [
  { method: "GET", path: "/reports", access: "treasurer", handle: (ctx) => indexPage(ctx) },
  { method: "POST", path: "/reports/platform/import", access: "treasurer", handle: importPlatformExports },
  { method: "GET", path: "/reports/diagnostics", access: "treasurer", handle: diagnosticsPage },
  {
    method: "POST",
    path: "/reports/notifications/:id/retry",
    access: "treasurer",
    async handle(ctx) {
      await ctx.form();
      const id = Number(ctx.params["id"] ?? "");
      if (!Number.isInteger(id) || id <= 0 || !retryNotification(ctx.db, id)) {
        ctx.text("That message is not paused or no longer exists.", 400);
        return;
      }
      ctx.redirect("/reports/diagnostics");
    },
  },

  {
    method: "GET",
    path: "/reports/accounts/formatted-accounts.csv",
    access: "treasurer",
    handle: (ctx) => {
      const fy = financialYearParam(ctx);
      const report = buildAccountsReport(ctx.db, fy);
      sendCsv(ctx, `formatted-accounts-fy${fyFilenamePart(fy)}.csv`, formattedAccountsCsv(report));
    },
  },
  {
    method: "GET",
    path: "/reports/accounts/all-transactions.csv",
    access: "treasurer",
    handle: (ctx) => {
      const fy = financialYearParam(ctx);
      sendCsv(ctx, `all-transactions-fy${fyFilenamePart(fy)}.csv`, allTransactionsCsv(ctx.db, fy));
    },
  },
  {
    method: "GET",
    path: "/reports/accounts/accounts-summary.csv",
    access: "treasurer",
    handle: (ctx) => {
      const fy = financialYearParam(ctx);
      const report = buildAccountsReport(ctx.db, fy);
      sendCsv(ctx, `accounts-summary-fy${fyFilenamePart(fy)}.csv`, accountsSummaryCsv(report));
    },
  },
  {
    method: "GET",
    path: "/reports/accounts/accounts-notes.csv",
    access: "treasurer",
    handle: (ctx) => {
      const fy = financialYearParam(ctx);
      const report = buildAccountsReport(ctx.db, fy);
      sendCsv(ctx, `accounts-notes-fy${fyFilenamePart(fy)}.csv`, accountsNotesCsv(ctx.db, report));
    },
  },

  {
    method: "GET",
    path: "/reports/donations-totals.csv",
    access: "treasurer",
    handle: (ctx) => {
      const stripeImport = loadStripePayments(ctx.db);
      const rows = donationsTotalsRows(ctx.db, stripeImport);
      sendCsv(ctx, "donations-totals.csv", donationsTotalsCsv(rows));
    },
  },

  {
    method: "GET",
    path: "/reports/examiner-pack.csv",
    access: "treasurer",
    handle: (ctx) => {
      const fy = financialYearParam(ctx);
      const rows = examinerPackRows(ctx.db, fy);
      sendCsv(ctx, `examiner-pack-fy${fyFilenamePart(fy)}.csv`, examinerPackCsv(rows));
    },
  },

  { method: "GET", path: "/reports/eject", access: "treasurer", handle: (ctx) => ejectPage(ctx) },
  {
    method: "GET",
    path: "/reports/eject/download/:filename",
    access: "treasurer",
    handle: (ctx) => downloadEjectedFile(ctx),
  },
];

// -------------------------------------------------------------------- index

function indexPage(ctx: Ctx, notice = ""): void {
  const fy = defaultFinancialYear(ctx.db);
  const body: string[] = [];

  body.push(notice);
  body.push(`<h2>2026 drive reconciliation</h2>`);
  body.push(driveReconciliationSection(ctx));
  body.push(platformImportSection(ctx));

  body.push(`<h2>Reports</h2>`);
  body.push(`<div class="cards">`);
  body.push(
    reportCard("Formatted Accounts", `/reports/accounts/formatted-accounts.csv?fy=${encodeURIComponent(fy)}`, `Receipts & payments, FY${fy}`),
  );
  body.push(
    reportCard("All Transactions", `/reports/accounts/all-transactions.csv?fy=${encodeURIComponent(fy)}`, `The year's ledger with a running balance`),
  );
  body.push(
    reportCard("Accounts Summary", `/reports/accounts/accounts-summary.csv?fy=${encodeURIComponent(fy)}`, `Category × fund pivot`),
  );
  body.push(
    reportCard("Accounts Notes", `/reports/accounts/accounts-notes.csv?fy=${encodeURIComponent(fy)}`, `Treasurer statement & numbered notes`),
  );
  body.push(reportCard("Donations Totals Summary rows", "/reports/donations-totals.csv", `Per chapter-year, generated from the ledger`));
  body.push(
    reportCard("Independent Examiner Pack", `/reports/examiner-pack.csv?fy=${encodeURIComponent(fy)}`, `Transactions, receipts, approvals, reconciliation status`),
  );
  body.push(reportCard("Eject to CSV", "/reports/eject", `Every table in the database — the escape hatch`));
  body.push(reportCard("Diagnostics", "/reports/diagnostics", "Integrity and operations checks"));
  body.push(`</div>`);

  ctx.html(layout({ title: "Reports", nav: TREASURER_NAV, active: "/reports", body: body.join("\n") }));
}

/**
 * What a browser calls a .csv file varies by operating system: Windows
 * commonly reports the Excel type, and a file with no registered handler
 * arrives as application/octet-stream. All of these are read as text, and
 * `parseMultipart` checks the bytes really are text rather than a binary format
 * wearing a CSV label.
 */
const PLATFORM_CSV_MEDIA_TYPES: ReadonlySet<string> = new Set([
  "text/csv",
  "text/plain",
  "application/csv",
  "application/vnd.ms-excel",
  "application/octet-stream",
]);

/** One pseudonymous export per fundraiser, with room for a multi-year upload. */
const MAX_PLATFORM_CSV_FILES = 12;

function platformImportSection(ctx: Ctx): string {
  const stats = ctx.db.prepare(
    `SELECT
       (SELECT COUNT(*) FROM imports WHERE kind = 'platform-donations') AS importCount,
       (SELECT COUNT(*) FROM platform_donations) AS donationCount`,
  ).get() as { importCount: number; donationCount: number };
  return `<details class="filter-panel"${stats.importCount === 0 ? " open" : ""}>
    <summary>Platform attribution · ${stats.importCount} export${stats.importCount === 1 ? "" : "s"}, ${stats.donationCount} counted rows</summary>
    <p>Upload the pseudonymous export from each fundraiser. The raw files are not stored; donor names, emails, addresses and payment identifiers are ignored.</p>
    <form method="post" action="/reports/platform/import" enctype="multipart/form-data">
      <label for="platformFiles">Pseudonymous CSV exports</label>
      <input id="platformFiles" name="platformFiles" type="file" accept=".csv,text/csv" multiple required>
      <div class="actions"><button type="submit">Import and reconcile</button></div>
    </form>
  </details>`;
}

async function importPlatformExports(ctx: Ctx): Promise<void> {
  try {
    const parsed = await parseMultipart(ctx.req, {
      allowedMediaTypes: PLATFORM_CSV_MEDIA_TYPES,
      textMediaTypes: PLATFORM_CSV_MEDIA_TYPES,
      maxFileBytes: 2_000_000,
      maxFiles: MAX_PLATFORM_CSV_FILES,
    });
    ctx.validateCsrf(parsed.fields);
    const files = parsed.files.filter((file) => file.fieldName === "platformFiles");
    if (files.length === 0) throw new Error("Choose at least one platform pseudonymous CSV export.");
    const { results, review } = transact(ctx.db, () => {
      const results = files.map((file) =>
        importPlatformDonationsCsv(ctx.db, file.bytes.toString("utf8"), file.filename),
      );
      return { results, review: resolveDriveReviewIfReconciled(ctx.db, ctx.actor ?? "Treasurer platform import") };
    });
    const inserted = results.reduce((sum, result) => sum + result.inserted, 0);
    const retained = results.reduce((sum, result) => sum + result.parsed.donations.length, 0);
    const excluded = results.reduce((sum, result) => sum + result.parsed.discardedRowCount, 0);
    indexPage(ctx, banner("ok", `<p><strong>${files.length} export${files.length === 1 ? "" : "s"} checked.</strong> ` +
      `${inserted} new donor-free rows stored; ${retained} counted rows read and ${excluded} excluded by the platform flag. ` +
      `${review.resolved ? "All four controls pass and the ledger review flag is closed." : `The review stays open: ${esc(review.message)}`}</p>`));
  } catch (error) {
    indexPage(ctx, banner("bad", `<p><strong>Nothing was imported.</strong> ${esc(error instanceof Error ? error.message : String(error))}</p>`));
  }
}

function diagnosticsPage(ctx: Ctx): void {
  const checks = runIntegrityChecks(ctx.db, getPenceSetting(ctx.db, "opening.balance_pence"));
  const operations = ["mail", "sla", "backup"].map((name) =>
    operationState(ctx.db, name as "mail" | "sla" | "backup"),
  );
  const pending = pendingNotifications(ctx.db);
  const deliveryDetail = pending.length === 0
    ? ""
    : `<details class="filter-panel"><summary>Pending email delivery · ${pending.length}</summary>
        <p class="muted">Messages retry with increasing delays and pause after ${MAX_NOTIFICATION_DELIVERY_ATTEMPTS} failures. Recipient addresses and message contents are deliberately hidden. Fix mail delivery before re-queueing a paused message; invitation links remain copyable from Chapters.</p>
        ${table(
          ["Type", "Queued", "Delivery", "Last error", "Action"],
          pending.slice(0, 20).map((notification) => {
            const nextAttempt = nextNotificationAttemptAt(notification);
            const paused = nextAttempt === undefined;
            return [
              esc(notification.kind.replaceAll("_", " ")),
              esc(formatUkDateTime(notification.createdAt)),
              paused
                ? `<span class="pill warn">Paused after ${notification.attempts} attempts</span>`
                : notification.attempts === 0
                  ? `<span class="pill">Queued</span>`
                  : `<span class="pill warn">Retry ${notification.attempts + 1} of ${MAX_NOTIFICATION_DELIVERY_ATTEMPTS}</span><br><span class="muted">${esc(nextAttempt)}</span>`,
              esc(redactEmailAddresses(
                notification.lastError ||
                  (notification.attempts > 0
                    ? "Delivery failed without a diagnostic"
                    : "Waiting for the first attempt"),
              )),
              paused
                ? `<form method="post" action="/reports/notifications/${notification.id}/retry"><button type="submit" class="secondary">Re-queue</button></form>`
                : "",
            ];
          }),
        )}
      </details>`;
  ctx.html(layout({
    title: "Diagnostics",
    nav: TREASURER_NAV,
    active: "/reports",
    subtitle: `Checked ${new Date().toISOString()}`,
    body:
      `<h2>Financial integrity</h2>${table(
        ["Check", "Status", "Detail"],
        checks.map((check) => [
          esc(check.name),
          `<span class="pill ${check.passed ? "ok" : "bad"}">${check.passed ? "Pass" : "Fail"}</span>`,
          esc(check.detail),
        ]),
      )}<h2>Operations</h2>${table(
        ["Operation", "Last success", "Last error"],
        operations.map((state, index) => [
          esc(["Mail", "SLA reminders", "Backup"][index]!),
          esc(state?.lastSucceededAt ?? "Not yet"),
          esc(state?.lastError || "None"),
        ]),
      )}${deliveryDetail}`,
  }));
}

const EMAIL_ADDRESS = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu;

function redactEmailAddresses(value: string): string {
  return value.replaceAll(EMAIL_ADDRESS, "[email hidden]");
}

function driveReconciliationSection(ctx: Ctx): string {
  const stripeImport = loadStripePayments(ctx.db);
  if (stripeImport === undefined) {
    return banner(
      "warn",
      `<p>No Stripe Payments data has been imported yet. Run <code>import-stripe</code> on the raw export; ` +
        `only donor-free accounting fields are retained in the database.</p>`,
    );
  }

  const result = reconcileDrive(ctx.db, stripeImport);
  const totals = stripeImport.totals;

  const summary = `<p class="muted">${totals.count} Paid Stripe rows — gross ${formatPence(totals.grossPence)}, fees ${formatPence(
    totals.feePence,
  )}, refunds ${formatPence(totals.refundedPence)}, net ${formatPence(totals.netPence)}${
    result.payout === undefined
      ? ""
      : `. Payout identified: ${formatPence(result.payout.bankAmountPence)} from ${esc(result.payout.counterparty)} on ${esc(
          result.payout.date,
        )}.`
  }</p>`;

  return summary + checksTable(result.checks);
}

function checksTable(checks: readonly ReconciliationCheck[]): string {
  const rows = checks.map((check) => [
    esc(check.name),
    `<span class="pill ${pillClass(check.status)}">${esc(statusLabel(check.status))}</span>`,
    esc(check.detail),
  ]);
  return table(["Check", "Status", "Detail"], rows);
}

function pillClass(status: ReconciliationStatus): string {
  if (status === "pass") return "ok";
  if (status === "fail") return "bad";
  return "warn";
}

function statusLabel(status: ReconciliationStatus): string {
  if (status === "pass") return "PASS";
  if (status === "fail") return "FAIL";
  return "CANNOT RUN";
}

function reportCard(label: string, href: string, note: string): string {
  return (
    `<div class="card"><div class="label">${esc(label)}</div>` +
    `<div class="value"><a href="${esc(href)}">Download</a></div>` +
    `<div class="note">${esc(note)}</div></div>`
  );
}

// ------------------------------------------------------------------- eject

function ejectPage(ctx: Ctx): void {
  const result = ejectToCsv(ctx.db, EJECT_DIR);
  const rows = result.files.map((file) => [
    `<a href="/reports/eject/download/${esc(basename(file.path))}">${esc(basename(file.path))}</a>`,
    esc(String(file.rowCount)),
    esc(file.description),
  ]);

  const body = `
    <p class="muted">Generated ${esc(result.generatedAt)} into <code>${esc(result.outDir)}</code>. Every table in the
    database, laid out so a human could load it into Google Sheets and carry on without this application. Payee
    bank details (encrypted or otherwise) are never included in this or any export.</p>
    ${table(["File", "Rows", "What it is"], rows)}
  `;

  ctx.html(layout({ title: "Eject to CSV", nav: TREASURER_NAV, active: "/reports", body }));
}

function downloadEjectedFile(ctx: Ctx): void {
  const filename = ctx.params["filename"] ?? "";
  if (!/^[a-zA-Z0-9_.-]+\.csv$/.test(filename)) {
    ctx.text("Invalid filename.", 400);
    return;
  }

  const path = resolve(join(EJECT_DIR, filename));
  if (!path.startsWith(resolve(EJECT_DIR) + sep)) {
    ctx.text("Not found.", 404);
    return;
  }
  if (!existsSync(path)) {
    ctx.text("Not found — generate it first from /reports/eject.", 404);
    return;
  }

  const content = readFileSync(path, "utf8");
  ctx.res.writeHead(200, {
    "content-type": "text/csv; charset=utf-8",
    "content-disposition": `attachment; filename="${filename}"`,
    "cache-control": "no-store",
  });
  ctx.res.end(content);
}

// ------------------------------------------------------------------- shared

function financialYearParam(ctx: Ctx): string {
  return ctx.query.get("fy") ?? defaultFinancialYear(ctx.db);
}

function fyFilenamePart(fy: string): string {
  return fy.replaceAll("/", "-");
}

function sendCsv(ctx: Ctx, filename: string, content: string): void {
  writeCsvText(join(OUT_DIR, filename), content);
  ctx.res.writeHead(200, {
    "content-type": "text/csv; charset=utf-8",
    "content-disposition": `attachment; filename="${filename}"`,
    "cache-control": "no-store",
  });
  ctx.res.end(content);
}

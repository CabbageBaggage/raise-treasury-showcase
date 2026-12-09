import type { Db } from "../../db/index.ts";
import { transact } from "../../db/index.ts";
import { parseCoopExport } from "../../bank/coop-text.ts";
import { parseMultipart } from "../../receipts/multipart.ts";
import type { Route } from "../server.ts";
import type { Ctx } from "../server.ts";
import { banner, esc, layout, money, table, TREASURER_NAV } from "../html.ts";
import { formatUkDate } from "../../core/dates.ts";
import { formatPence, parsePounds } from "../../core/money.ts";
import { importCoopCsv, matchImportedRequests, type BankImportResult } from "../../bank/import.ts";
import { postBankTransaction, type ManualBankPosting } from "../../domain/bank-postings.ts";
import { CATEGORIES, FUNDS, FUND_LABELS, isCategory, isFund } from "../../domain/funds.ts";
import { matchToBank } from "../../domain/requests.ts";

/**
 * The bank spine. Every row imported from the Co-op export must end up
 * matched to the ledger — that is the design's central rule — so this page
 * exists to make an unmatched row impossible to miss.
 */

type BankRow = {
  readonly id: number;
  readonly txnDate: string;
  readonly paymentType: string;
  readonly bankReference: string;
  readonly counterparty: string;
  readonly amountPence: number;
  readonly posted: number;
};

function bankRows(db: Db): BankRow[] {
  return db
    .prepare(
      `SELECT b.id AS id, b.txn_date AS txnDate, b.payment_type AS paymentType,
              b.bank_reference AS bankReference, b.counterparty AS counterparty,
              b.amount_pence AS amountPence,
              CAST(COALESCE((SELECT SUM(l.amount_pence) FROM ledger_entries l
                             WHERE l.bank_transaction_id = b.id), 0) AS INTEGER) AS posted
       FROM bank_transactions b
       ORDER BY b.txn_date DESC, b.id DESC`,
    )
    .all() as unknown as BankRow[];
}

function unmatchedCallout(rows: readonly BankRow[]): string {
  const unmatched = rows.filter((row) => row.posted !== row.amountPence);
  if (unmatched.length === 0) {
    return `<p class="empty">No bank transactions need matching.</p>`;
  }
  return banner(
    "bad",
    `<p><strong>${unmatched.length} bank row(s) are not fully posted to the ledger.</strong> The rule is that every bank row must end matched — these need attention:</p>
     ${table(
       ["Date", "Counterparty", "Bank amount", "Posted so far", "Difference"],
       unmatched.map((row) => [
         esc(formatUkDate(row.txnDate)),
         esc(row.counterparty === "" ? "(none on statement)" : row.counterparty),
         money(row.amountPence),
         money(row.posted),
         money(row.amountPence - row.posted),
       ]),
     )}`,
  );
}

function bankTable(rows: readonly BankRow[]): string {
  return table(
    ["Date", "Type", "Reference", "Counterparty", "Amount", "Posted", ""],
    rows.map((row) => [
      esc(formatUkDate(row.txnDate)),
      esc(row.paymentType),
      esc(row.bankReference),
      esc(row.counterparty),
      money(row.amountPence),
      row.posted === row.amountPence
        ? `<span class="pill ok">Posted</span>`
        : `<span class="pill bad">Unposted</span>`,
      `<a href="/bank/${row.id}">${row.posted === row.amountPence ? "View" : "Resolve"}</a>`,
    ]),
  );
}

type ChapterOption = { readonly id: string; readonly name: string; readonly status: string };
type PaidRequestCandidate = {
  readonly id: number;
  readonly ref: string;
  readonly chapterName: string;
  readonly purpose: string;
  readonly paidOn: string;
  readonly paidReference: string;
};

function bankRow(db: Db, id: number): BankRow | undefined {
  return db
    .prepare(
      `SELECT b.id AS id, b.txn_date AS txnDate, b.payment_type AS paymentType,
              b.bank_reference AS bankReference, b.counterparty AS counterparty,
              b.amount_pence AS amountPence,
              CAST(COALESCE((SELECT SUM(l.amount_pence) FROM ledger_entries l
                             WHERE l.bank_transaction_id = b.id), 0) AS INTEGER) AS posted
       FROM bank_transactions b WHERE b.id = ?`,
    )
    .get(id) as unknown as BankRow | undefined;
}

function chapterOptions(db: Db): ChapterOption[] {
  return db
    .prepare(`SELECT id, name, status FROM chapters WHERE status <> 'closed' ORDER BY is_national DESC, name`)
    .all() as unknown as ChapterOption[];
}

function paidRequestCandidates(db: Db, row: BankRow): PaidRequestCandidate[] {
  if (row.amountPence >= 0) return [];
  return db
    .prepare(
      `SELECT pr.id, pr.ref, c.name AS chapterName, pr.purpose,
              pr.paid_on AS paidOn, pr.paid_reference AS paidReference
       FROM payment_requests pr JOIN chapters c ON c.id = pr.chapter_id
       WHERE pr.status = 'paid' AND pr.amount_pence = ?
       ORDER BY pr.paid_on, pr.id`,
    )
    .all(-row.amountPence) as unknown as PaidRequestCandidate[];
}

function plainPounds(pence: number): string {
  const absolute = Math.abs(pence);
  return `${pence < 0 ? "-" : ""}${Math.floor(absolute / 100)}.${String(absolute % 100).padStart(2, "0")}`;
}

function optionsMarkup(values: readonly string[], selected: string, labels?: Readonly<Record<string, string>>): string {
  return values
    .map(
      (value) =>
        `<option value="${esc(value)}"${value === selected ? " selected" : ""}>${esc(labels?.[value] ?? value.replaceAll("_", " "))}</option>`,
    )
    .join("");
}

function postingFields(
  index: number,
  chapters: readonly ChapterOption[],
  row: BankRow,
  values: Readonly<Record<string, string>>,
): string {
  const prefix = `posting${index}`;
  const amount = values[`${prefix}Amount`] ?? (index === 1 ? plainPounds(row.amountPence) : "");
  const chapter = values[`${prefix}Chapter`] ?? (index === 1 ? "national" : "");
  const fund = values[`${prefix}Fund`] ?? (index === 1 ? "unrestricted" : "");
  const category = values[`${prefix}Category`] ?? "";
  const chapterItems = chapters
    .map(
      (candidate) =>
        `<option value="${esc(candidate.id)}"${candidate.id === chapter ? " selected" : ""}>${esc(candidate.name)}${
          candidate.status === "dormant" ? " (dormant)" : ""
        }</option>`,
    )
    .join("");

  return `
    <fieldset class="card">
      <legend>Posting ${index}${index === 1 ? "" : " (optional split)"}</legend>
      <label>Amount (£, signed exactly as the bank row)</label>
      <input name="${prefix}Amount" inputmode="decimal" value="${esc(amount)}">
      <label>Chapter</label>
      <select name="${prefix}Chapter"><option value="">—</option>${chapterItems}</select>
      <label>Fund</label>
      <select name="${prefix}Fund"><option value="">—</option>${optionsMarkup(FUNDS, fund, FUND_LABELS)}</select>
      <label>Category</label>
      <select name="${prefix}Category"><option value="">—</option>${optionsMarkup(CATEGORIES, category)}</select>
      <label>Beneficiary charity (required only for Designated)</label>
      <input name="${prefix}DesignatedTo" value="${esc(values[`${prefix}DesignatedTo`] ?? "")}">
      <label>Description</label>
      <input name="${prefix}Description" value="${esc(values[`${prefix}Description`] ?? "")}">
      <label><input type="checkbox" name="${prefix}NeedsReview" value="1"${
        values[`${prefix}NeedsReview`] === "1" ? " checked" : ""
      }> Keep this posting flagged for review</label>
      <label>Review note</label>
      <input name="${prefix}ReviewNote" value="${esc(values[`${prefix}ReviewNote`] ?? "")}">
    </fieldset>
  `;
}

function existingPostingTable(db: Db, id: number): string {
  const rows = db
    .prepare(
      `SELECT c.name AS chapterName, l.fund, l.category, l.description, l.amount_pence AS amountPence, l.source
       FROM ledger_entries l JOIN chapters c ON c.id = l.chapter_id
       WHERE l.bank_transaction_id = ? ORDER BY l.id`,
    )
    .all(id) as unknown as {
    chapterName: string;
    fund: string;
    category: string;
    description: string;
    amountPence: number;
    source: string;
  }[];
  return table(
    ["Chapter", "Fund", "Category", "Description", "Amount", "Source"],
    rows.map((entry) => [
      esc(entry.chapterName),
      esc(entry.fund.replaceAll("_", " ")),
      esc(entry.category.replaceAll("_", " ")),
      esc(entry.description),
      money(entry.amountPence),
      esc(entry.source),
    ]),
  );
}

function resolvePage(
  ctx: Ctx,
  id: number,
  options: { readonly error?: string; readonly values?: Readonly<Record<string, string>> } = {},
): void {
  const row = bankRow(ctx.db, id);
  if (row === undefined) {
    ctx.html(layout({ title: "Bank transaction not found", body: `<p class="empty">No such bank row.</p>`, brand: "dual" }), 404);
    return;
  }
  const posted = row.posted === row.amountPence;
  const candidates = paidRequestCandidates(ctx.db, row);
  const values = options.values ?? {};
  const notice =
    options.error === undefined
      ? ctx.query.get("posted") === "1"
        ? banner("ok", `<p><strong>Posted.</strong> The ledger entries add back to the bank row exactly.</p>`)
        : ""
      : banner("bad", `<p><strong>Nothing was posted.</strong> ${esc(options.error)}</p>`);

  const requestMatch =
    !posted && candidates.length > 0
      ? `
        <h2>Match a paid request</h2>
        <p class="muted">Use this when the bank payment came from the request workflow. It posts the request and closes its bank match.</p>
        ${table(
          ["Request", "Chapter", "Purpose", "Paid", "Reference", ""],
          candidates.map((request) => [
            esc(request.ref),
            esc(request.chapterName),
            esc(request.purpose),
            esc(request.paidOn),
            esc(request.paidReference),
            `<form method="post" action="/bank/${row.id}/match-request">
               <input type="hidden" name="requestId" value="${request.id}">
               <button type="submit">Match</button>
             </form>`,
          ]),
        )}
      `
      : "";

  const manual = posted
    ? `<h2>Ledger postings</h2>${existingPostingTable(ctx.db, row.id)}`
    : `
      ${requestMatch}
      <h2>Post another kind of bank transaction</h2>
      <p class="muted">
        Use this for sponsorship, bank fees, AMF payments and anything else that did not come from a payment request.
        For a split transaction, the parts must add back to ${esc(formatPence(row.amountPence))} exactly. Nothing is saved on a mismatch.
      </p>
      <form method="post" action="/bank/${row.id}/post">
        ${[1, 2, 3, 4].map((index) => postingFields(index, chapterOptions(ctx.db), row, values)).join("")}
        <label>Audit note (optional)</label>
        <textarea name="note">${esc(values["note"] ?? "")}</textarea>
        <div class="actions"><button type="submit">Post to ledger</button></div>
      </form>
    `;

  ctx.html(
    layout({
      title: `Bank transaction #${row.id}`,
      nav: TREASURER_NAV,
      active: "/bank",
      subtitle: `${formatUkDate(row.txnDate)} · ${formatPence(row.amountPence)}`,
      body: `
        ${notice}
        <div class="cards">
          <div class="card"><div class="label">Counterparty</div><div>${esc(row.counterparty || "—")}</div></div>
          <div class="card"><div class="label">Bank reference</div><div>${esc(row.bankReference || "—")}</div></div>
          <div class="card"><div class="label">Payment type</div><div>${esc(row.paymentType || "—")}</div></div>
          <div class="card"><div class="label">Status</div><div>${
            posted ? `<span class="pill ok">Fully posted</span>` : `<span class="pill bad">Unposted</span>`
          }</div></div>
        </div>
        ${manual}
        <p><a href="/bank">&larr; Back to all bank transactions</a></p>
      `,
    }),
  );
}

function routeId(ctx: Ctx): number | undefined {
  const id = Number(ctx.params["id"]);
  return Number.isInteger(id) && id > 0 ? id : undefined;
}

async function postManual(ctx: Ctx): Promise<void> {
  const id = routeId(ctx);
  if (id === undefined) {
    ctx.html(layout({ title: "Bank transaction not found", body: `<p class="empty">No such bank row.</p>`, brand: "dual" }), 404);
    return;
  }
  const form = await ctx.form();
  try {
    const postings: ManualBankPosting[] = [];
    for (const index of [1, 2, 3, 4]) {
      const prefix = `posting${index}`;
      const amountText = (form[`${prefix}Amount`] ?? "").trim();
      const chapterId = (form[`${prefix}Chapter`] ?? "").trim();
      const fundText = (form[`${prefix}Fund`] ?? "").trim();
      const categoryText = (form[`${prefix}Category`] ?? "").trim();
      const description = (form[`${prefix}Description`] ?? "").trim();
      const designatedTo = (form[`${prefix}DesignatedTo`] ?? "").trim();
      const reviewNote = (form[`${prefix}ReviewNote`] ?? "").trim();
      const anyValue = [amountText, chapterId, fundText, categoryText, description, designatedTo, reviewNote].some(
        (value) => value !== "",
      );
      if (!anyValue) continue;
      if (!isFund(fundText)) throw new Error(`Posting ${index} needs a valid fund.`);
      if (!isCategory(categoryText)) throw new Error(`Posting ${index} needs a valid category.`);
      postings.push({
        chapterId,
        fund: fundText,
        amountPence: parsePounds(amountText),
        category: categoryText,
        description,
        ...(designatedTo !== "" ? { designatedTo } : {}),
        ...(form[`${prefix}NeedsReview`] === "1" ? { needsReview: true, reviewNote } : {}),
      });
    }
    postBankTransaction(ctx.db, {
      bankTransactionId: id,
      actor: ctx.actor ?? "",
      note: form["note"] ?? "",
      postings,
    });
    ctx.redirect(`/bank/${id}?posted=1`);
  } catch (error) {
    resolvePage(ctx, id, { error: error instanceof Error ? error.message : String(error), values: form });
  }
}

async function matchRequest(ctx: Ctx): Promise<void> {
  const id = routeId(ctx);
  if (id === undefined) {
    ctx.html(layout({ title: "Bank transaction not found", body: `<p class="empty">No such bank row.</p>`, brand: "dual" }), 404);
    return;
  }
  const form = await ctx.form();
  try {
    const requestId = Number(form["requestId"]);
    if (!Number.isInteger(requestId) || requestId <= 0) throw new Error("Choose a valid paid request.");
    const actor = ctx.actor;
    if (actor === undefined || actor === "") throw new Error("Your signed-in identity is missing. Sign in again.");
    matchToBank(ctx.db, requestId, id, actor);
    ctx.redirect(`/bank/${id}?posted=1`);
  } catch (error) {
    resolvePage(ctx, id, { error: error instanceof Error ? error.message : String(error) });
  }
}

function importForm(): string {
  return `<h2>Upload a Co-operative Bank export</h2>
    <p>Choose the original CSV transaction report or TXT Mini Statement from online banking. Overlapping exports are checked for duplicates. Paid requests are matched automatically only when the amount, date and payment reference identify one unique match.</p>
    <form method="post" action="/bank/import" enctype="multipart/form-data">
      <label for="statement-file">Bank export (.csv or .txt)</label>
      <input id="statement-file" name="file" type="file" accept=".csv,.txt,text/csv,text/plain" required>
      <div class="actions"><button type="submit">Upload and import</button><button type="submit" name="preview" value="1">Check file without importing</button></div>
    </form>
    <details><summary>Paste an export instead</summary><form method="post" action="/bank/import">
      <label for="csv">CSV or TXT contents</label><textarea id="csv" name="csv" required></textarea>
      <button type="submit">Import pasted export</button></form></details>`;
}

function importResultNotice(result: BankImportResult, matched: number): string {
  const parsed = result.parsed;
  const summary = `
    <p>Parsed ${parsed.transactions.length} transaction row(s)${
    parsed.skippedRows > 0 ? ` (skipped ${parsed.skippedRows} junk/footer row(s))` : ""
  }${
    parsed.firstDate !== undefined && parsed.lastDate !== undefined
      ? `, covering ${formatUkDate(parsed.firstDate)} to ${formatUkDate(parsed.lastDate)}`
      : ""
  }.</p>
    <ul>
      <li>${result.inserted} new row(s) inserted</li>
      <li>${matched} paid request(s) matched automatically</li>
      <li>${result.alreadyPresent} row(s) already present (skipped)</li>
      <li>${result.beforeOpening} historical row(s) before the books’ opening date excluded</li>
      <li>Money in: ${esc(formatPence(parsed.totalInPence))} &middot; money out: ${esc(formatPence(parsed.totalOutPence))} &middot; net: ${esc(formatPence(parsed.netPence))}</li>
    </ul>
  `;

  if (result.fileAlreadyImported) {
    return banner("warn", `<p><strong>This exact file was already imported before.</strong> No new import record was created.</p>${summary}`);
  }

  if (result.inserted === 0) {
    return banner("warn", `<p><strong>Nothing new.</strong> Every eligible row was already present, or the export only contained history before the books’ opening date.</p>${summary}`);
  }

  return banner(
    "warn",
    `<p><strong>${result.inserted} new bank row(s) imported.</strong> Paid requests with unique exact matches have been posted. Any remaining "Unposted" rows below need review.</p>${summary}`,
  );
}

function bankBody(db: Db, notice?: string): string {
  const rows = bankRows(db);
  return `
    ${notice ?? ""}
    ${unmatchedCallout(rows)}
    <h2>All bank transactions</h2>
    ${bankTable(rows)}
    ${importForm()}
  `;
}

export const bankRoutes: readonly Route[] = [
  {
    method: "GET",
    path: "/bank",
    access: "treasurer",
    handle(ctx) {
      ctx.html(
        layout({
          title: "Bank",
          nav: TREASURER_NAV,
          active: "/bank",
          body: bankBody(ctx.db),
        }),
      );
    },
  },
  { method: 'GET', path: '/bank/import', access: 'treasurer', handle(ctx) {
    ctx.html(layout({title:'Import bank statement',nav:TREASURER_NAV,active:'/bank',body:importForm()+`<p><a href="/bank">View bank transactions</a></p>`}));
  } },
  {
    method: "GET",
    path: "/bank/:id",
    access: "treasurer",
    handle(ctx) {
      const id = routeId(ctx);
      if (id === undefined) {
        ctx.html(layout({ title: "Bank transaction not found", body: `<p class="empty">No such bank row.</p>`, brand: "dual" }), 404);
        return;
      }
      resolvePage(ctx, id);
    },
  },
  { method: "POST", path: "/bank/:id/post", access: "treasurer", handle: (ctx) => postManual(ctx) },
  { method: "POST", path: "/bank/:id/match-request", access: "treasurer", handle: (ctx) => matchRequest(ctx) },
  {
    method: "POST",
    path: "/bank/import",
    access: "treasurer",
    async handle(ctx) {
      try {
        let pasted = ''; let filename = 'pasted-import.csv'; let preview = false;
        if ((ctx.req.headers['content-type'] ?? '').startsWith('multipart/form-data')) {
          const mediaTypes = new Set(['text/csv','text/plain','application/csv','application/vnd.ms-excel','application/octet-stream']);
          const parsed = await parseMultipart(ctx.req,{allowedMediaTypes:mediaTypes,textMediaTypes:mediaTypes,maxFileBytes:2*1024*1024,maxFiles:1});
          ctx.validateCsrf(parsed.fields);
          preview = parsed.fields['preview'] === '1';
          const file = parsed.files.find(f=>f.fieldName==='file');
          if (!file || !/\.(csv|txt)$/i.test(file.filename)) throw new Error('Choose one original .csv or .txt bank export.');
          pasted = file.bytes.toString('utf8'); filename=file.filename;
        } else { const form=await ctx.form(); pasted=form['csv']??''; preview=form['preview']==='1'; }

        if (pasted.trim() === "") {
          ctx.html(
            layout({
              title: "Bank",
              nav: TREASURER_NAV,
              active: "/bank",
              body: bankBody(ctx.db, banner("bad", `<p>Choose a CSV or TXT export, or paste its contents — nothing was imported.</p>`)),
            }),
            400,
          );
          return;
        }

        if (preview) {
          const parsed = parseCoopExport(pasted);
          const opening = ctx.db.prepare("SELECT value FROM settings WHERE key='opening.date'").get() as {value:string}|undefined;
          let historical=0; let existing=0; const fresh: typeof parsed.transactions[number][] = [];
          for (const row of parsed.transactions) {
            if (opening && row.date < opening.value) historical++;
            else if (ctx.db.prepare('SELECT id FROM bank_transactions WHERE dedupe_key=?').get(row.dedupeKey)) existing++;
            else fresh.push(row);
          }
          ctx.html(layout({title:'Check bank export',nav:TREASURER_NAV,active:'/bank',body:banner('ok',`<p><strong>File checked. Nothing was imported.</strong></p><p>${parsed.transactions.length} transactions: ${fresh.length} new, ${existing} already present, ${historical} before the books’ opening date.</p><p>New payments without a unique paid-request match will need review after importing.</p>`)+(fresh.length ? table(["Date","Reference","Counterparty","Amount"],fresh.map(row=>[esc(formatUkDate(row.date)),esc(row.bankReference),esc(row.counterparty),money(row.amountPence)])) : "")+importForm()}));
          return;
        }

        const {result,matched} = transact(ctx.db,()=>{
          const result=importCoopCsv(ctx.db,pasted,filename);
          const matched=matchImportedRequests(ctx.db,result.parsed,ctx.actor??'bank-import');
          return {result,matched};
        });
        ctx.html(
          layout({
            title: "Bank",
            nav: TREASURER_NAV,
            active: "/bank",
            body: bankBody(ctx.db, importResultNotice(result,matched)),
          }),
        );
      } catch (error) {
        ctx.html(
          layout({
            title: "Bank",
            nav: TREASURER_NAV,
            active: "/bank",
            body: bankBody(
              ctx.db,
              banner("bad", `<p><strong>Import failed.</strong> Nothing was saved.</p><p>${esc(error instanceof Error ? error.message : String(error))}</p>`),
            ),
          }),
          400,
        );
      }
    },
  },
];

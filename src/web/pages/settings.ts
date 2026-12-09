import type { Db } from "../../db/index.ts";
import { transact } from "../../db/index.ts";
import type { Route } from "../server.ts";
import { banner, esc, layout, TREASURER_NAV } from "../html.ts";
import { isRealDate } from "../../core/dates.ts";
import { formatPence, parsePounds } from "../../core/money.ts";
import { setSetting } from "../../domain/settings.ts";

/**
 * Policy knobs, editable in one form. These exist as settings rather than
 * constants precisely because several of them are genuinely unsettled (see
 * src/domain/settings.ts) — this page is where that gets resolved without a
 * deploy.
 */

type SettingRow = {
  readonly key: string;
  readonly value: string;
  readonly kind: "pence" | "integer" | "text" | "date" | "boolean";
  readonly label: string;
  readonly help: string;
};

const GROUP_LABELS: Record<string, string> = {
  opening: "Opening position (Phase 1 reconstruction)",
  financial_year: "Financial year",
  approval: "Approvals",
  sla: "Service levels",
  duplicate_guard: "Duplicate guard",
  receipts: "Receipt extraction",
  reserves: "Reserves policy",
  match_funding: "Match funding",
  amf: "AMF",
};

const GROUP_ORDER = [
  "opening",
  "financial_year",
  "approval",
  "sla",
  "duplicate_guard",
  "receipts",
  "reserves",
  "match_funding",
  "amf",
];

function allSettings(db: Db): SettingRow[] {
  return db
    .prepare(`SELECT key, value, kind, label, help FROM settings WHERE key NOT LIKE 'budget.workspace.%' ORDER BY key`)
    .all() as unknown as SettingRow[];
}

function groupOf(key: string): string {
  return key.split(".")[0] ?? key;
}

function groupLabel(group: string): string {
  return GROUP_LABELS[group] ?? group;
}

function orderedGroups(rows: readonly SettingRow[]): string[] {
  const present = new Set(rows.map((row) => groupOf(row.key)));
  const known = GROUP_ORDER.filter((group) => present.has(group));
  const unknown = [...present].filter((group) => !GROUP_ORDER.includes(group)).sort();
  return [...known, ...unknown];
}

/**
 * The displayed/editable value for a field. `submitted`, when present, is the
 * raw form body from a failed validation attempt — the user's own input is
 * echoed back rather than silently reverting to the last-saved value.
 */
function displayValue(row: SettingRow, submitted: Record<string, string> | undefined): string {
  if (row.kind === "boolean") {
    return submitted === undefined ? row.value : submitted[row.key] === "true" ? "true" : "false";
  }
  if (submitted !== undefined) return submitted[row.key] ?? "";
  if (row.kind === "pence") return formatPence(Number.parseInt(row.value, 10));
  return row.value;
}

function fieldMarkup(row: SettingRow, submitted: Record<string, string> | undefined, error: string | undefined): string {
  const value = displayValue(row, submitted);
  const help = row.kind === "pence" ? `${row.help} Enter as pounds, e.g. "200.00".`.trim() : row.help;

  let input: string;
  if (row.kind === "boolean") {
    input = `<label><input type="checkbox" id="${esc(row.key)}" name="${esc(row.key)}" value="true"${
      value === "true" ? " checked" : ""
    }> Enabled</label>`;
  } else if (row.kind === "date") {
    input = `<input type="date" id="${esc(row.key)}" name="${esc(row.key)}" value="${esc(value)}">`;
  } else if (row.kind === "integer") {
    input = `<input type="number" step="1" min="0" id="${esc(row.key)}" name="${esc(row.key)}" value="${esc(value)}">`;
  } else {
    input = `<input type="text" id="${esc(row.key)}" name="${esc(row.key)}" value="${esc(value)}">`;
  }

  return `
    <label for="${esc(row.key)}">${esc(row.label)}</label>
    ${help.trim() !== "" ? `<p class="muted">${esc(help)}</p>` : ""}
    ${error !== undefined ? `<p class="pill bad">${esc(error)}</p>` : ""}
    ${input}
  `;
}

type RenderOptions = {
  readonly message?: { readonly kind: "ok" | "bad"; readonly text: string };
  readonly submitted?: Record<string, string>;
  readonly errors?: Record<string, string>;
};

function settingsBody(db: Db, options: RenderOptions): string {
  const rows = allSettings(db);
  const groups = orderedGroups(rows);

  const sections = groups
    .map((group) => {
      const groupRows = rows.filter((row) => groupOf(row.key) === group);
      return `
        <h2>${esc(groupLabel(group))}</h2>
        ${groupRows
          .map((row) => fieldMarkup(row, options.submitted, options.errors?.[row.key]))
          .join("")}
      `;
    })
    .join("");

  return `
    ${options.message === undefined ? "" : banner(options.message.kind, `<p>${esc(options.message.text)}</p>`)}
    <form method="post" action="/settings">
      ${sections}
      <div class="actions"><button type="submit">Save all</button></div>
    </form>
  `;
}

export const settingsRoutes: readonly Route[] = [
  {
    method: "GET",
    path: "/settings",
    access: "treasurer",
    handle(ctx) {
      const saved = ctx.query.get("saved") === "1";
      ctx.html(
        layout({
          title: "Settings",
          nav: TREASURER_NAV,
          active: "/settings",
          body: settingsBody(ctx.db, saved ? { message: { kind: "ok", text: "Settings saved." } } : {}),
        }),
      );
    },
  },
  {
    method: "POST",
    path: "/settings",
    access: "treasurer",
    async handle(ctx) {
      const form = await ctx.form();
      const rows = allSettings(ctx.db);
      const errors: Record<string, string> = {};
      const updates: { key: string; value: string }[] = [];

      for (const row of rows) {
        if (row.kind === "boolean") {
          updates.push({ key: row.key, value: form[row.key] === "true" ? "true" : "false" });
          continue;
        }

        const raw = (form[row.key] ?? "").trim();
        if (raw === "") {
          errors[row.key] = "This field cannot be empty.";
          continue;
        }

        if (row.kind === "pence") {
          try {
            updates.push({ key: row.key, value: String(parsePounds(raw)) });
          } catch {
            errors[row.key] = `"${raw}" is not a valid amount in pounds — try something like 200.00.`;
          }
        } else if (row.kind === "integer") {
          if (!/^\d+$/.test(raw)) {
            errors[row.key] = `"${raw}" is not a whole, non-negative number.`;
          } else {
            updates.push({ key: row.key, value: String(Number.parseInt(raw, 10)) });
          }
        } else if (row.kind === "date") {
          if (!isRealDate(raw)) {
            errors[row.key] = `"${raw}" is not a valid date.`;
          } else {
            updates.push({ key: row.key, value: raw });
          }
        } else {
          updates.push({ key: row.key, value: raw });
        }
      }

      if (Object.keys(errors).length > 0) {
        ctx.html(
          layout({
            title: "Settings",
            nav: TREASURER_NAV,
            active: "/settings",
            body: settingsBody(ctx.db, {
              message: { kind: "bad", text: "Nothing was saved — fix the highlighted field(s) and try again." },
              submitted: form,
              errors,
            }),
          }),
          400,
        );
        return;
      }

      transact(ctx.db, () => {
        for (const update of updates) setSetting(ctx.db, update.key, update.value);
      });

      ctx.redirect("/settings?saved=1");
    },
  },
];

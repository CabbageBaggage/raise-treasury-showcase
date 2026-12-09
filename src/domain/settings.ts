import type { Db } from "../db/index.ts";
import { nowIso } from "../db/index.ts";

/**
 * Policy knobs. These are settings rather than constants so an authorised
 * operator can change policy without a deploy. The seeded values are sample
 * defaults for the demo books: a £200 second-approval threshold, and a sample
 * reserves policy whose stated totals differ from the sum of its components,
 * so the app can show both figures side by side.
 */

export type SettingKind = "pence" | "integer" | "text" | "date" | "boolean";

export type SettingSeed = {
  readonly key: string;
  readonly value: string;
  readonly kind: SettingKind;
  readonly label: string;
  readonly help: string;
};

export const SETTING_SEEDS: readonly SettingSeed[] = [
  {
    key: "approval.director_threshold_pence",
    value: "20000",
    kind: "pence",
    label: "Second national-officer approval threshold",
    help:
      "Payments at or above this amount need one Treasurer and one President approval, recorded by two people. " +
      "The sample default is £200.",
  },
  {
    key: "approval.mentor_rule_text",
    value: "Purchases over £100, or over 30% of chapter funds, whichever is higher, need mentor approval",
    kind: "text",
    label: "Chapter mentor approval rule",
    help: "Retired. Kept only so historical records remain intelligible; it is not shown or enforced.",
  },
  {
    key: "approval.self_approval_blocked",
    value: "true",
    kind: "boolean",
    label: "Block self-approval",
    help: "A national officer cannot approve their own claim; it routes to the other officer.",
  },
  {
    key: "sla.approved_unpaid_days",
    value: "7",
    kind: "integer",
    label: "Payment SLA (days)",
    help:
      "An approved request still unpaid after this many days is chased, so a slow reimbursement is " +
      "noticed in days rather than months. The default matches a 7-day payment promise.",
  },
  {
    key: "duplicate_guard.window_days",
    value: "60",
    kind: "integer",
    label: "Duplicate guard window (days)",
    help:
      "A new request matching an existing payee and amount within this window is flagged, so a " +
      "resubmitted claim is caught before a second payment is made.",
  },
  {
    key: "receipts.auto_accept_enabled",
    value: "false",
    kind: "boolean",
    label: "Automatically accept eligible receipt extractions",
    help:
      "Keep off until receipt extraction has been evaluated on your own receipts with zero incorrectly auto-accepted amounts or currencies. " +
      "When off, eligible extractions are labelled but still require human review.",
  },
  {
    key: "receipts.max_age_days",
    value: "366",
    kind: "integer",
    label: "Maximum receipt age at submission (days)",
    help: "Older receipts are extracted but always routed to review.",
  },
  {
    key: "reserves.target_pence",
    value: "160000",
    kind: "pence",
    label: "Reserves target",
    help:
      "Reserves target. The sample policy states £1,600, while its components " +
      "(admin £1,200 + fees £900 + half of chapter costs £700) sum to £2,800. Seeded with the stated " +
      "figure; change it here, or derive it from the components below.",
  },
  {
    key: "reserves.minimum_pence",
    value: "50000",
    kind: "pence",
    label: "Reserves minimum",
    help: "Sample stated minimum of £500. Its components (£400 + £200 + £250) sum to £850.",
  },
  { key: "reserves.component_admin_target_pence", value: "120000", kind: "pence", label: "Reserves component: admin (target)", help: "" },
  { key: "reserves.component_admin_minimum_pence", value: "40000", kind: "pence", label: "Reserves component: admin (minimum)", help: "" },
  { key: "reserves.component_fees_target_pence", value: "90000", kind: "pence", label: "Reserves component: donation fees (target)", help: "" },
  { key: "reserves.component_fees_minimum_pence", value: "20000", kind: "pence", label: "Reserves component: donation fees (minimum)", help: "" },
  { key: "reserves.component_chapters_target_pence", value: "70000", kind: "pence", label: "Reserves component: 50% of chapter costs (target)", help: "" },
  { key: "reserves.component_chapters_minimum_pence", value: "25000", kind: "pence", label: "Reserves component: 50% of chapter costs (minimum)", help: "" },
  {
    key: "reserves.derive_total_from_components",
    value: "false",
    kind: "boolean",
    label: "Derive reserves total from components",
    help:
      "When on, the reserves position uses the sum of the components (£2,800/£850) instead of the " +
      "stated totals (£1,600/£500). Turn this on to treat the components as authoritative.",
  },
  {
    key: "financial_year.start_month",
    value: "8",
    kind: "integer",
    label: "Financial year start month",
    help: "RAISE's financial year runs 1 August – 31 July.",
  },
  {
    key: "opening.date",
    value: "2025-08-01",
    kind: "date",
    label: "Reconstruction opening date",
    help: "",
  },
  {
    key: "opening.balance_pence",
    value: "1493304",
    kind: "pence",
    label: "Reconstruction opening balance",
    help:
      "Sample opening balance for the demo books: £14,933.04 at 1 August 2025. The sample assumes no August " +
      "transactions, and treats a £150-higher figure in one sample source document as a " +
      "transcription error.",
  },
  {
    key: "app.base_url",
    value: "",
    kind: "text",
    label: "Public address of this app",
    help:
      "Used to build links in emails. Set it to the canonical Treasury origin, " +
      "https://treasury.example.org; links stay relative until then.",
  },
  {
    key: "amf.contact",
    value: "amf-contact@example.org",
    kind: "text",
    label: "AMF contact",
    help: "Recipient of the per-drive reconciliation pack.",
  },
  {
    key: "match_funding.default_route",
    value: "direct_to_amf",
    kind: "text",
    label: "Default match funding route",
    help:
      "With this route, match funders pay AMF directly and the money never enters the account. In the " +
      "sample books, a £3,000 Cambridge chapter-reserves contribution is the exception.",
  },
];

export function seedSettings(db: Db): void {
  const insert = db.prepare(
    `INSERT INTO settings (key, value, kind, label, help, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET label = excluded.label, help = excluded.help, kind = excluded.kind`,
  );
  const at = nowIso();
  for (const seed of SETTING_SEEDS) {
    insert.run(seed.key, seed.value, seed.kind, seed.label, seed.help, at);
  }
}

export function getSetting(db: Db, key: string): string {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value?: string } | undefined;
  if (row?.value === undefined) throw new Error(`Unknown setting ${key}`);
  return row.value;
}

export function getPenceSetting(db: Db, key: string): number {
  return Number.parseInt(getSetting(db, key), 10);
}

export function getIntegerSetting(db: Db, key: string): number {
  return Number.parseInt(getSetting(db, key), 10);
}

export function getBooleanSetting(db: Db, key: string): boolean {
  return getSetting(db, key) === "true";
}

export function setSetting(db: Db, key: string, value: string): void {
  const result = db.prepare("UPDATE settings SET value = ?, updated_at = ? WHERE key = ?").run(value, nowIso(), key);
  if (result.changes === 0) throw new Error(`Unknown setting ${key}`);
}

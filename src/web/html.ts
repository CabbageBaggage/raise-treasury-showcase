import { formatPence } from "../core/money.ts";

/**
 * Server-rendered HTML with no framework and no build step.
 *
 * Everything interpolated into a page goes through `esc`. The templates below
 * take strings that are ALREADY escaped or already markup; anything coming
 * from the database or a form must be wrapped in `esc` at the call site.
 */

export function esc(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Money, escaped and wrapped so negatives read clearly. */
export function money(pence: number): string {
  const text = esc(formatPence(pence));
  return `<span class="money ${pence < 0 ? "negative" : ""}">${text}</span>`;
}

export type NavItem = { readonly href: string; readonly label: string };
export type BrandMode = "raise" | "mwa" | "dual";

export function brandForChapter(chapterId: string): BrandMode {
  if (chapterId === "national") return "dual";
  return chapterId === "cambridge" ? "mwa" : "raise";
}

export const TREASURER_NAV: readonly NavItem[] = [
  { href: "/", label: "Overview" },
  { href: "/money", label: "Activity" },
  { href: "/chapters", label: "Chapters" },
  { href: "/budget", label: "Plan & spend" },
  { href: "/more", label: "More" },
];

export const DIRECTOR_NAV: readonly NavItem[] = [
  ...TREASURER_NAV,
];

const MONEY_PATHS = ["/money", "/requests", "/bank", "/ledger", "/receipts"];
const MORE_PATHS = ["/more", "/reports", "/training/register", "/users", "/settings"];

function navItemActive(href: string, active: string | undefined): boolean {
  if (active === undefined) return false;
  const path = href.split("?")[0] ?? href;
  if (href === "/money") return MONEY_PATHS.some((path) => active === path || active.startsWith(`${path}/`));
  if (href === "/budget") return active === "/budget" || active.startsWith("/budget/") || active === "/spending" || active.startsWith("/spending/");
  if (href === "/more") return MORE_PATHS.some((path) => active === path || active.startsWith(`${path}/`));
  return path === active;
}

export function chapterNav(chapterId: string): readonly NavItem[] {
  const root = `/chapter/${encodeURIComponent(chapterId)}`;
  return [
    { href: root, label: "Overview" },
    { href: `${root}/submit`, label: "Submit" },
    { href: `${root}/activity`, label: "Activity" },
    { href: `${root}/payment-details`, label: "Payment details" },
    { href: `/help?chapter=${encodeURIComponent(chapterId)}`, label: "Help" },
  ];
}

export function layout(options: {
  title: string;
  body: string;
  nav?: readonly NavItem[];
  active?: string;
  subtitle?: string;
  homeHref?: string;
  chapterName?: string;
  chapterMode?: boolean;
  brand?: BrandMode;
}): string {
  const nav = (options.nav ?? [])
    .map(
      (item) =>
        `<a href="${esc(item.href)}"${navItemActive(item.href, options.active) ? ' class="active" aria-current="page"' : ""}>${esc(item.label)}</a>`,
    )
    .join("");

  const inferredStaff = (options.nav ?? []).some((item) => item.href === "/chapters");
  const brand = options.brand ?? (inferredStaff ? "dual" : "raise");
  const brandName = brand === "mwa" ? "May Week Alternative" : "Raise";
  const brandSlogan = brand === "mwa" ? "A New Way to Celebrate" : "A Celebration of Giving";
  const brandMarks = brand === "dual"
    ? `<span class="brand-marks dual" role="img" aria-label="Raise and May Week Alternative"><img class="neutral-logo" src="/assets/neutral-logo.png" width="48" height="33" alt=""><img class="mwa-logo" src="/assets/mwa-logo.png" width="70" height="20" alt=""></span>`
    : `<span class="brand-marks single" aria-hidden="true"><img class="neutral-logo" src="/assets/neutral-logo.png" width="48" height="33" alt=""></span>`;
  const footerIdentity = brand === "mwa"
    ? `<strong>May Week Alternative: A New Way to Celebrate</strong><span>Finance administered by Raise: A Celebration of Giving · Charity number: 1202899</span>`
    : `<strong>Raise: A Celebration of Giving</strong><span>Charity number: 1202899</span>`;
  const contextualQuery = brand === "mwa" ? "?chapter=cambridge" : "";
  const chapterContext = options.chapterMode === true && options.chapterName !== undefined
    ? `<div class="chapter-context"><span>Current chapter</span><strong>${esc(options.chapterName)}</strong></div>`
    : "";

  return `<!doctype html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<link rel="icon" type="image/png" href="/assets/neutral-logo.png">
<title>${esc(options.title)} — ${esc(brandName)}</title>
<style>${STYLES}</style>
</head>
<body class="${options.chapterMode === true ? "chapter-mode " : ""}brand-${brand}">
<header>
  <div class="header-inner">
    <div class="brand"><a href="${esc(options.homeHref ?? "/")}">${brandMarks}<span class="brand-copy"><strong>${esc(brandName)}</strong><small>${esc(brandSlogan)}</small></span></a></div>
    <nav aria-label="Primary navigation">${nav}</nav>
    ${(options.nav ?? []).length === 0 ? "" : `<div class="utility-links">${options.chapterMode === true ? "" : `<a class="help-link" href="/help">Help</a>`}<form method="post" action="/logout" class="inline-form"><button type="submit" class="link-button account-link">Sign out</button></form></div>`}
  </div>
</header>
<div class="brand-bar" aria-hidden="true"><span></span><span></span><span></span><span></span></div>
<div class="sample-banner" role="note" style="background:#fff4d6;color:#4a3b00;text-align:center;padding:.4rem 1rem;font-size:.9rem;border-bottom:1px solid #e8d48a">Demo build: the bundled books are synthetic sample data. Anything imported or entered later is not covered by this label.</div>
${chapterContext}
<main>
  <h1>${esc(options.title)}</h1>
  ${options.subtitle === undefined ? "" : `<p class="subtitle">${esc(options.subtitle)}</p>`}
  ${options.body}
</main>
<footer><div class="footer-inner">${footerIdentity}<span><a href="/help${contextualQuery}">Help &amp; links</a> · <a href="/privacy${contextualQuery}">Privacy</a> · <a href="mailto:treasurer@joinraise.org">Contact</a></span></div></footer>
<script type="module" src="/assets/receipt-upload.js"></script>
</body>
</html>`;
}

/** A banner for a passing or failing state. */
export function banner(kind: "ok" | "warn" | "bad", markup: string): string {
  return `<div class="banner ${kind}">${markup}</div>`;
}

export function table(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  if (rows.length === 0) return `<p class="empty">Nothing here.</p>`;
  const head = headers.map((header) => `<th>${esc(header)}</th>`).join("");
  const body = rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`).join("");
  return `<div class="scroll"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

const STYLES = `
:root {
  --raise-blue: #63c8d4; --raise-purple: #5d215e; --raise-red: #ad2e53;
  --raise-orange: #e88452; --raise-yellow: #f2ca1a;
  --bg: #f6fafb; --panel: #fff; --ink: #29252d; --muted: #6f6973; --line: #d9e8ea;
  --accent: var(--raise-purple); --ok: #237148; --warn: #765200; --bad: #9b2130;
}
* { box-sizing: border-box; }
.inline-form { display:inline; margin:0; } .link-button { border:0; background:none; padding:0; font:inherit; color:inherit; text-decoration:underline; cursor:pointer; }
body { margin: 0; background: var(--bg); color: var(--ink); min-width: 320px;
  font: 16px/1.55 "Nunito Sans", "Helvetica Neue", Helvetica, Arial, sans-serif; }
header { background: var(--raise-blue); position: relative; z-index: 10; }
.header-inner { max-width: 1120px; margin: 0 auto; padding: .55rem 1.5rem; display: flex;
  gap: .8rem 1.25rem; align-items: center; }
.brand a { display: inline-flex; align-items: center; gap: .65rem; color: #fff; text-decoration: none; }
.brand-marks { display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto; }
.brand-marks img { display: block; object-fit: contain; }
.brand-marks.single { width: 48px; height: 44px; }
.brand-marks.single .neutral-logo { width: 48px; height: 33px; }
.brand-marks.dual { gap: .45rem; }
.brand-marks.dual .neutral-logo { width: 48px; height: 33px; }
.brand-marks.dual .mwa-logo { width: 70px; height: 20px; }
.brand strong { display: block; font-size: 1.1rem; line-height: 1.15; letter-spacing: -.01em; }
.brand small { display: block; color: #fff; opacity: .86; font-size: .7rem; letter-spacing: .025em; }
nav { display: flex; gap: .25rem; align-items: center; margin-left: auto; }
nav a { color: #fff; text-decoration: none; font-size: .87rem; font-weight: 700;
  min-height: 44px; padding: .65rem .72rem; border-radius: 10px; display: inline-flex; align-items: center; }
nav a:hover, nav a:focus-visible, nav a.active { background: var(--raise-purple); color: #fff; }
.utility-links { display: flex; align-items: center; gap: .7rem; border-left: 1px solid rgba(255,255,255,.45); padding-left: .7rem; }
.utility-links a { color: #fff; text-decoration: none; font-size: .84rem; white-space: nowrap; }
.help-link:hover, .help-link:focus-visible { text-decoration: underline; text-underline-offset: .18rem; }
.account-link { color: #fff; font-size: .84rem; padding: .55rem .2rem; white-space: nowrap; }
.brand-bar { height: 5px; display: grid; grid-template-columns: repeat(4, 1fr); }
.brand-bar span:nth-child(1) { background: var(--raise-purple); }
.brand-bar span:nth-child(2) { background: var(--raise-red); }
.brand-bar span:nth-child(3) { background: var(--raise-orange); }
.brand-bar span:nth-child(4) { background: var(--raise-yellow); }
.chapter-context { background: #fff; border-bottom: 1px solid var(--line); padding: .45rem max(1rem, calc((100% - 1120px) / 2 + 1.5rem)); display: flex; gap: .45rem; align-items: baseline; }
.chapter-context span { color: var(--muted); font-size: .72rem; text-transform: uppercase; letter-spacing: .045em; }
.chapter-context strong { color: var(--raise-purple); font-size: .86rem; }
main { max-width: 1000px; min-height: calc(100vh - 185px); margin: 0 auto; padding: 2rem 1.5rem 3rem; }
footer { margin-top: 2rem; background: var(--raise-blue); color: #fff; font-size: .82rem; }
.footer-inner { max-width: 1000px; margin: 0 auto; padding: 1.15rem 1.5rem; display: flex;
  flex-wrap: wrap; justify-content: space-between; gap: .4rem 1.5rem; }
footer a { color: #fff; }
h1 { font-size: clamp(1.65rem, 4vw, 2.15rem); line-height: 1.15; color: var(--raise-purple); margin: .25rem 0 .35rem; letter-spacing: -.025em; }
h2 { font-size: 1.18rem; color: var(--raise-purple); margin: 2rem 0 .7rem; }
h3 { font-size: .96rem; margin: 1.25rem 0 .5rem; }
.subtitle { color: var(--muted); margin: 0 0 1.2rem; }
.scroll { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; font-size: .92rem; background: var(--panel); border-radius: 10px; overflow: hidden; }
th, td { text-align: left; padding: .5rem .7rem; border-bottom: 1px solid var(--line); vertical-align: top; }
th { font-weight: 700; color: var(--raise-purple); background: #f0fafb; font-size: .8rem; text-transform: uppercase; letter-spacing: .04em; }
td .money, th .money { font-variant-numeric: tabular-nums; }
.money { font-variant-numeric: tabular-nums; white-space: nowrap; }
.money.negative { color: var(--bad); }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: .8rem; margin: 1rem 0; }
.card { background: var(--panel); border: 1px solid var(--line); border-top: 4px solid var(--raise-blue); border-radius: 14px; padding: 1rem 1.1rem; box-shadow: 0 4px 18px rgba(50,72,78,.06); }
.card.action-card { color: var(--ink); text-decoration: none; min-height: 145px; display: flex; flex-direction: column; justify-content: space-between; transition: transform .15s ease, box-shadow .15s ease; }
.card.action-card:hover, .card.action-card:focus-visible { transform: translateY(-2px); box-shadow: 0 8px 24px rgba(50,72,78,.12); outline: 3px solid rgba(99,200,212,.35); }
.action-card strong { color: var(--raise-purple); font-size: 1.05rem; }
.action-card .arrow { color: var(--raise-purple); font-size: 1.35rem; }
.hero-value { background: var(--raise-purple); color: #fff; border: 0; border-top: 5px solid var(--raise-yellow); padding: 1.25rem; }
.hero-value .label, .hero-value .note { color: rgba(255,255,255,.78); }
.hero-value .value, .hero-value .money { color: #fff; font-size: clamp(2rem, 8vw, 3.25rem); }
.card .label { color: var(--muted); font-size: .8rem; text-transform: uppercase; letter-spacing: .04em; }
.card .value { color: var(--raise-purple); font-size: 1.35rem; font-weight: 700; font-variant-numeric: tabular-nums; margin-top: .25rem; }
.card .note { color: var(--muted); font-size: .8rem; margin-top: .3rem; }
.banner { border-radius: 10px; padding: .7rem 1rem; margin: .8rem 0; border: 1px solid var(--line); background: #f0fafb; }
.banner.ok { border-left: 4px solid var(--ok); }
.banner.warn { border-left: 4px solid var(--warn); }
.banner.bad { border-left: 4px solid var(--bad); }
.empty { color: var(--muted); font-style: italic; }
form { margin: 1rem 0; }
label { display: block; margin: .7rem 0 .2rem; font-size: .9rem; color: var(--muted); }
input, select, textarea { width: 100%; min-height: 46px; padding: .68rem .75rem; font-family: inherit; font-size: 16px; line-height: 1.4; color: var(--ink);
  background: #fff; border: 1px solid #cbdcdf; border-radius: 8px; }
input[type="checkbox"], input[type="radio"] { width: 1.1rem; height: 1.1rem; min-height: 0; padding: 0; margin: 0 .35rem 0 0; vertical-align: -.16rem; }
input:focus, select:focus, textarea:focus { outline: 3px solid rgba(99,200,212,.35); border-color: var(--raise-purple); }
textarea { min-height: 8rem; }
button, .button { min-height: 44px; font: inherit; font-weight: 700; padding: .65rem 1rem; border-radius: 10px; border: 1px solid var(--accent);
  background: var(--accent); color: #fff; cursor: pointer; }
button:hover, button:focus-visible, .button:hover, .button:focus-visible { filter: brightness(1.08); }
.button { display: inline-flex; align-items: center; justify-content: center; text-decoration: none; }
button.secondary { background: transparent; color: var(--accent); }
.button.secondary-link { background: #fff; color: var(--accent); }
.actions { display: flex; gap: .5rem; flex-wrap: wrap; align-items: center; }
.danger-zone { border: 1px solid var(--bad); border-radius: 12px; padding: .2rem 1rem; margin: 1.4rem 0; background: #fff; }
.danger-zone > summary { color: var(--bad); font-weight: 700; }
.danger-zone button { border-color: var(--bad); color: var(--bad); }
.pill { display: inline-block; padding: .1rem .5rem; border-radius: 999px; font-size: .78rem;
  border: 1px solid var(--line); color: var(--muted); }
.pill.ok { color: var(--ok); border-color: var(--ok); }
.pill.warn { color: var(--warn); border-color: var(--warn); }
.pill.bad { color: var(--bad); border-color: var(--bad); }
a { color: var(--accent); }
small, .muted { color: var(--muted); }
.section-head { display: flex; align-items: baseline; justify-content: space-between; gap: 1rem; margin-top: 1.8rem; }
.section-head h2 { margin: 0; }
.task-list { display: grid; gap: .55rem; margin: 1rem 0; }
.task-row { display: flex; align-items: center; justify-content: space-between; gap: 1rem; background: #fff; border: 1px solid var(--line); border-radius: 12px; padding: .85rem 1rem; color: var(--ink); text-decoration: none; }
.task-row:hover, .task-row:focus-visible { border-color: var(--raise-purple); outline: 2px solid rgba(93,33,94,.12); }
.task-count { min-width: 2rem; height: 2rem; border-radius: 999px; display: inline-grid; place-items: center; background: var(--raise-purple); color: #fff; font-weight: 800; }
.hub-grid { display: grid; grid-template-columns: repeat(auto-fit,minmax(210px,1fr)); gap: .8rem; }
.hub-link { background: #fff; border: 1px solid var(--line); border-radius: 12px; padding: 1rem; color: var(--ink); text-decoration: none; }
.hub-link strong { color: var(--raise-purple); display: block; margin-bottom: .2rem; }
.share-grid { display: grid; grid-template-columns: repeat(auto-fit,minmax(250px,1fr)); gap: .75rem; margin: .8rem 0; }
.share-card { display: flex; flex-direction: column; gap: .45rem; background: #fff; border: 1px solid var(--line); border-radius: 14px; padding: 1rem; }
.share-card h3 { color: var(--raise-purple); margin: 0; font-size: 1rem; }
.share-card p { color: var(--muted); margin: 0; font-size: .88rem; }
.share-card .share-action { margin-top: auto; padding-top: .35rem; }
.share-card .share-action .button { width: 100%; color: var(--accent); }
.share-copy { display: flex; gap: .45rem; align-items: stretch; padding-top: .35rem; }
.share-copy input { min-width: 0; min-height: 44px; padding: .55rem .65rem; color: var(--muted); background: #f7fafb; font-size: 1rem; }
.share-copy button { flex: 0 0 auto; min-height: 44px; padding: .55rem .75rem; }
.copy-status { min-height: 1.25rem; color: var(--ok); font-size: .78rem; }
.review-tabs { display: inline-flex; gap: .3rem; padding: .25rem; margin: 0 0 .8rem; background: #eaf3f4; border-radius: 12px; }
.review-tabs a { min-height: 42px; display: inline-flex; align-items: center; gap: .4rem; padding: .55rem .8rem; border-radius: 9px; color: var(--muted); text-decoration: none; font-weight: 750; }
.review-tabs a.active { color: #fff; background: var(--raise-purple); }
.review-tabs a span { min-width: 1.5rem; height: 1.5rem; display: inline-grid; place-items: center; border-radius: 999px; background: rgba(255,255,255,.8); color: var(--raise-purple); font-size: .75rem; }
.filter-panel { margin: 0 0 1rem; }
.filter-panel form { margin-bottom: .2rem; }
.ledger-filter-grid { display: grid; grid-template-columns: repeat(4,minmax(130px,1fr)); gap: .7rem; }
.ledger-filter-grid label { margin-top: .3rem; }
.review-intro { display: flex; flex-wrap: wrap; align-items: baseline; gap: .35rem 1rem; padding: .8rem 1rem; background: #fff; border: 1px solid var(--line); border-radius: 12px; }
.review-intro strong { color: var(--raise-purple); }
.review-intro span { color: var(--muted); }
.review-group .section-head { margin-top: 1.6rem; }
.review-group .section-head + p { margin-top: 0; }
.review-list { display: grid; gap: .75rem; }
.review-card { display: grid; gap: .7rem; background: #fff; border: 1px solid var(--line); border-left: 4px solid var(--raise-orange); border-radius: 14px; padding: 1rem; box-shadow: 0 4px 18px rgba(50,72,78,.05); }
.review-card-heading { display: flex; justify-content: space-between; align-items: start; gap: 1rem; }
.review-card-heading small, .review-card-heading strong { display: block; }
.review-card-heading strong { margin-top: .18rem; color: var(--ink); }
.review-card-heading > span { flex: 0 0 auto; color: var(--raise-purple); font-weight: 800; }
.review-question { padding: .75rem .85rem; background: #fff8ee; border-radius: 10px; }
.review-question strong { color: #8a4d1b; font-size: .82rem; text-transform: uppercase; letter-spacing: .04em; }
.review-question p { margin: .25rem 0 0; }
.review-meta { display: flex; flex-wrap: wrap; gap: .35rem .75rem; color: var(--muted); font-size: .82rem; }
.review-card > .button { justify-self: start; }
.classification-editor { margin-top: 1rem; }
.workflow-grid { display: grid; grid-template-columns: repeat(auto-fit,minmax(210px,1fr)); gap: .75rem; margin: .8rem 0; }
.workflow-card { background: #fff; border: 1px solid var(--line); border-top: 4px solid var(--raise-blue); border-radius: 14px; padding: 1rem; }
.workflow-card h3 { color: var(--raise-purple); margin: 0 0 .35rem; }
.workflow-card p { margin: 0; color: var(--muted); font-size: .9rem; }
.workflow-card .button { margin-top: .8rem; }
details { background: #fff; border: 1px solid var(--line); border-radius: 12px; padding: .8rem 1rem; margin: .65rem 0; }
summary { cursor: pointer; color: var(--raise-purple); font-weight: 750; min-height: 44px; display: flex; align-items: center; }
.progress { height: .65rem; background: #e8eff0; border-radius: 999px; overflow: hidden; margin: .7rem 0 .35rem; }
.progress > span { display: block; height: 100%; background: var(--raise-purple); border-radius: inherit; }
.status-line { display: flex; justify-content: space-between; gap: 1rem; align-items: center; }
.budget-year-nav { display: flex; gap: .55rem; overflow-x: auto; padding: .15rem 0 .35rem; margin: .4rem 0 1.35rem; scrollbar-width: thin; }
.budget-year-nav a { flex: 0 0 auto; min-width: 132px; padding: .7rem .85rem; border: 1px solid var(--line); border-radius: 12px; background: #fff; color: var(--ink); text-decoration: none; }
.budget-year-nav a strong, .budget-year-nav a small { display: block; }
.budget-year-nav a small { margin-top: .1rem; }
.budget-year-nav a.active { border-color: var(--raise-purple); box-shadow: inset 0 0 0 1px var(--raise-purple); }
.budget-year-nav a.create { border-style: dashed; color: var(--raise-purple); }
.empty-state-card, .creator-card { background: linear-gradient(135deg,#fff 45%,#eefafb); border: 1px solid var(--line); border-top: 5px solid var(--raise-yellow); border-radius: 16px; padding: clamp(1.15rem,4vw,2rem); box-shadow: 0 8px 28px rgba(50,72,78,.08); }
.empty-state-card h2, .creator-card h2 { font-size: clamp(1.35rem,3vw,1.8rem); margin: .35rem 0; }
.empty-state-card p { max-width: 620px; }
.step-kicker { color: var(--raise-red); font-size: .78rem; font-weight: 800; text-transform: uppercase; letter-spacing: .08em; }
.creator-card { display: grid; grid-template-columns: minmax(240px,.9fr) minmax(300px,1.1fr); gap: 1.5rem; align-items: start; }
.creator-card form { margin: 0; padding: 1rem; background: rgba(255,255,255,.82); border: 1px solid var(--line); border-radius: 12px; }
.creator-steps .card { display: grid; grid-template-columns: auto 1fr; column-gap: .65rem; align-items: center; }
.creator-steps .card p { grid-column: 2; margin: .15rem 0 0; }
.planning-workspace { background: linear-gradient(135deg,#fff 60%,#f0fafb); border: 1px solid var(--line); border-top: 5px solid var(--raise-blue); border-radius: 16px; padding: clamp(1rem,3vw,1.5rem); margin-bottom: 1.5rem; }
.planning-workspace .section-head { margin-top: 0; }
.planning-workspace table input { min-width: 8rem; max-width: 11rem; margin: 0; }
.planning-summary { grid-template-columns: repeat(3,minmax(0,1fr)); }
.step-number { width: 2rem; height: 2rem; display: grid; place-items: center; border-radius: 999px; background: var(--raise-purple); color: #fff; font-weight: 800; }
.history-note { display: flex; gap: .65rem 1rem; align-items: baseline; flex-wrap: wrap; background: #f0fafb; border: 1px solid var(--line); border-radius: 12px; padding: .75rem 1rem; }
.history-note strong { color: var(--raise-purple); }
.history-note span { color: var(--muted); }
.timeline { position: relative; display: grid; gap: .65rem; margin: .8rem 0; }
.timeline-item { display: grid; grid-template-columns: minmax(150px,.4fr) minmax(260px,1fr) auto; gap: .8rem 1rem; align-items: start; background: #fff; border: 1px solid var(--line); border-radius: 12px; padding: .85rem 1rem; }
.timeline-item strong, .timeline-item small { display: block; }
.timeline-item p { margin: 0; }
.filter-bar { display: grid; grid-template-columns: minmax(150px,1fr) minmax(180px,1.4fr) auto; gap: .8rem; align-items: end; background: #fff; border: 1px solid var(--line); border-radius: 14px; padding: .9rem 1rem; }
.filter-bar label { margin-top: 0; }
.spending-snapshot { display: grid; grid-template-columns: minmax(190px,.7fr) minmax(360px,1.5fr); gap: 1rem; align-items: center; background: #fff; border: 1px solid var(--line); border-top: 4px solid var(--raise-orange); border-radius: 14px; padding: 1rem 1.1rem; box-shadow: 0 4px 18px rgba(50,72,78,.06); }
.spending-snapshot .label { color: var(--muted); font-size: .8rem; text-transform: uppercase; letter-spacing: .04em; }
.spending-snapshot .value { color: var(--raise-purple); font-size: 1.8rem; font-weight: 800; }
.chart-card { background: #fff; border: 1px solid var(--line); border-radius: 14px; padding: 1rem; }
.ranked-bars { display: grid; gap: .8rem; }
.rank-row { background: #fff; border: 1px solid var(--line); border-radius: 12px; padding: .75rem .9rem; }
.rank-row-link { display: block; color: var(--ink); text-decoration: none; transition: transform .12s ease, border-color .12s ease, box-shadow .12s ease; }
.rank-row-link:hover, .rank-row-link:focus-visible { transform: translateY(-1px); border-color: var(--raise-purple); box-shadow: 0 6px 18px rgba(50,72,78,.08); outline: 2px solid rgba(93,33,94,.1); }
.rank-row-link small { color: var(--raise-purple); font-weight: 700; }
.rank-label { display: flex; justify-content: space-between; gap: 1rem; }
.rank-track { height: .65rem; background: #edf4f5; border-radius: 999px; overflow: hidden; margin: .45rem 0 .2rem; }
.rank-track span { display: block; height: 100%; background: var(--raise-purple); border-radius: inherit; }
.spending-kpis { grid-template-columns: repeat(2,minmax(0,1fr)); }
.spending-kpis .hero-value .value { font-size: clamp(2rem,5vw,2.8rem); }
.passed-onward { margin: 2rem 0 1.25rem; padding: 1rem 1.15rem 1.15rem; background: #fffaf0; border: 1px solid #eadcaa; border-top: 5px solid var(--raise-yellow); border-radius: 14px; }
.passed-onward .section-head { margin-top: 0; }
.passed-onward > p { max-width: 680px; margin: .4rem 0 1rem; color: var(--muted); }
.onward-summary { display: grid; grid-template-columns: minmax(180px,.45fr) minmax(360px,1fr); gap: 1rem; align-items: start; }
.onward-summary > div { padding: .45rem .25rem; }
.onward-summary .label { color: var(--muted); font-size: .8rem; text-transform: uppercase; letter-spacing: .04em; }
.onward-summary .value { color: var(--raise-purple); font-size: 1.8rem; font-weight: 800; margin: .1rem 0; }
.onward-summary table { margin: 0; }
.transaction-list { display: grid; gap: .65rem; margin: .8rem 0 1.5rem; }
.transaction-row { display: flex; justify-content: space-between; gap: 1rem; align-items: start; padding: .9rem 1rem; background: #fff; border: 1px solid var(--line); border-radius: 12px; }
.transaction-row > div { min-width: 0; }
.transaction-row small { display: block; margin-top: .25rem; }
.transaction-row .pill { margin-top: .45rem; }
.transaction-row-actions { flex: 0 0 auto; display: grid; justify-items: end; gap: .25rem; }
.transaction-row-actions > strong { color: var(--raise-purple); }
.transaction-row-actions a { font-size: .82rem; font-weight: 700; }
.activity-shortcuts { display: flex; gap: .45rem; overflow-x: auto; margin: 0 0 1rem; padding-bottom: .2rem; scrollbar-width: thin; }
.activity-shortcuts a { flex: 0 0 auto; padding: .5rem .75rem; color: var(--raise-purple); background: #fff; border: 1px solid var(--line); border-radius: 999px; text-decoration: none; font-weight: 700; font-size: .86rem; }
.activity-shortcuts a:hover, .activity-shortcuts a:focus-visible { border-color: var(--raise-purple); }
.activity-filter-bar { grid-template-columns: repeat(4,minmax(130px,1fr)) auto; }
.activity-search { grid-column: 1 / span 4; }
.activity-month { margin-top: 1.45rem; }
.activity-month > h2 { margin-bottom: .65rem; font-size: 1.15rem; }
.activity-feed { display: grid; gap: .65rem; }
.activity-item { display: grid; grid-template-columns: auto minmax(0,1fr); gap: .8rem; padding: .9rem 1rem; background: #fff; border: 1px solid var(--line); border-radius: 14px; box-shadow: 0 3px 14px rgba(50,72,78,.04); }
.activity-icon { width: 2.35rem; height: 2.35rem; display: grid; place-items: center; border-radius: 999px; font-weight: 900; font-size: 1.1rem; }
.activity-icon.in { color: #15643e; background: #e6f6ed; }
.activity-icon.out { color: var(--raise-purple); background: #f6edf7; }
.activity-icon.internal { color: #9a561e; background: #fff2e7; }
.activity-main { min-width: 0; }
.activity-title { display: flex; justify-content: space-between; align-items: baseline; gap: 1rem; }
.activity-title > strong { overflow-wrap: anywhere; }
.activity-main > small { display: block; margin-top: .12rem; }
.activity-amount { flex: 0 0 auto; font-size: 1.05rem; font-weight: 800; }
.activity-amount.in { color: #15643e; }
.activity-amount.out { color: var(--ink); }
.activity-amount.internal { color: #9a561e; font-size: .95rem; }
.activity-pills { display: flex; gap: .3rem; flex-wrap: wrap; margin-top: .6rem; }
.activity-running-balance { display: flex; justify-content: space-between; gap: 1rem; margin-top: .55rem; padding-top: .55rem; border-top: 1px solid var(--line); color: var(--muted); font-size: .86rem; }
.activity-running-balance strong { color: var(--ink); font-size: .95rem; }
.chapter-statement-hero { margin: 1.1rem 0 1.6rem; padding: 1rem; border: 1px solid var(--line); border-radius: 18px; background: linear-gradient(145deg,#fff 55%,#f8f1f8); }
.chapter-statement-hero .section-head { margin-top: 0; }
.chapter-statement-hero h2 { margin: .15rem 0 0; }
.chapter-statement-cards { margin-top: .9rem; }
.chapter-balance-link { display: inline-flex; align-items: center; gap: .3rem; font-weight: 750; text-decoration: none; }
.chapter-balance-link:hover, .chapter-balance-link:focus-visible { text-decoration: underline; }
.activity-item details { margin: .65rem 0 0; padding: 0; border: 0; border-radius: 0; }
.activity-item summary { min-height: 34px; font-size: .85rem; }
.allocation-list { display: grid; gap: .35rem; margin: .25rem 0 .7rem; }
.allocation-list > div { display: flex; justify-content: space-between; gap: 1rem; padding: .55rem .65rem; background: #f7fafb; border-radius: 9px; }
.allocation-list small { display: block; margin-top: .12rem; }
.allocation-list > div > strong { flex: 0 0 auto; }
.line-chart { position: relative; }
.line-chart svg { display: block; width: 100%; height: 250px; overflow: visible; }
.line-chart.compact svg { height: 105px; }
.chart-heading { display: flex; align-items: baseline; justify-content: space-between; gap: 1rem; margin-bottom: .25rem; color: var(--muted); }
.chart-heading strong { color: var(--raise-purple); font-size: 1.25rem; }
.chart-grid { stroke: #dce9ea; stroke-width: 1; vector-effect: non-scaling-stroke; }
.spending-line { fill: none; stroke: var(--raise-purple); stroke-width: 4; stroke-linecap: round; stroke-linejoin: round; vector-effect: non-scaling-stroke; }
.spending-point { fill: var(--raise-orange); stroke: #fff; stroke-width: 2; vector-effect: non-scaling-stroke; }
.line-axis { display: grid; grid-template-columns: repeat(12,1fr); text-align: center; margin-top: -.2rem; }
.line-axis small { color: var(--muted); font-size: .7rem; }
.chart-scale { position: absolute; inset: 3.05rem auto 1.6rem .1rem; display: flex; flex-direction: column-reverse; justify-content: space-between; pointer-events: none; }
.chart-scale span { color: var(--muted); font-size: .65rem; background: rgba(255,255,255,.8); padding-right: .2rem; }
@media (max-width: 760px) {
  .header-inner { padding: .5rem max(1rem, env(safe-area-inset-left)); gap: .35rem .5rem; flex-wrap: wrap; }
  .brand-marks.single { width: 42px; height: 40px; }
  .brand-marks.single .neutral-logo { width: 42px; height: 29px; }
  .brand-marks.dual { gap: .3rem; }
  .brand-marks.dual .neutral-logo { width: 42px; height: 29px; }
  .brand-marks.dual .mwa-logo { width: 59px; height: 17px; }
  .brand small { max-width: 130px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  header nav { order: 3; width: 100%; margin-left: 0; overflow-x: auto; scrollbar-width: none; }
  header nav a { font-size: .82rem; padding: .6rem .55rem; }
  .utility-links { margin-left: auto; border: 0; padding-left: 0; }
  .account-link { margin-left: auto; }
  main { padding: 1.35rem max(1rem, env(safe-area-inset-right)) calc(2rem + env(safe-area-inset-bottom)); }
  .footer-inner { padding: 1rem; flex-direction: column; }
  .cards { grid-template-columns: 1fr; }
  .chapter-mode main { padding-bottom: calc(6.2rem + env(safe-area-inset-bottom)); }
  .chapter-mode header nav { position: fixed; left: 0; right: 0; bottom: 0; z-index: 20; margin: 0; padding: .35rem max(.45rem,env(safe-area-inset-right)) calc(.35rem + env(safe-area-inset-bottom)) max(.45rem,env(safe-area-inset-left)); background: #fff; border-top: 1px solid var(--line); box-shadow: 0 -4px 18px rgba(50,72,78,.1); justify-content: space-around; overflow: visible; }
  .chapter-mode header nav a { color: var(--muted); background: transparent; flex: 1; justify-content: center; padding: .55rem .25rem; }
  .chapter-mode header nav a.active { color: var(--raise-purple); background: #f6edf7; }
  .chapter-mode .account-link { margin-left: auto; }
  .scroll { margin-inline: -1rem; padding-inline: 1rem; }
  .filter-bar { grid-template-columns: 1fr; }
  .activity-filter-bar { grid-template-columns: 1fr; }
  .activity-search { grid-column: auto; }
  .spending-snapshot { grid-template-columns: 1fr; }
  .onward-summary { grid-template-columns: 1fr; }
  .transaction-row { padding: .8rem; }
  .transaction-row-actions { min-width: 6rem; }
  .activity-item { padding: .8rem; gap: .65rem; }
  .activity-title { align-items: start; }
  .activity-title > strong { max-width: 65%; }
  .activity-amount { font-size: .95rem; }
  .allocation-list > div { flex-direction: column; gap: .25rem; }
  .line-chart svg { height: 205px; }
  .line-chart.compact svg { height: 95px; }
  .line-axis small { font-size: .6rem; }
  .creator-card { grid-template-columns: 1fr; }
  .planning-workspace th, .planning-workspace td { padding-inline: .4rem; font-size: .78rem; }
  .planning-workspace table input { min-width: 5.75rem; padding-inline: .45rem; }
  .timeline-item { grid-template-columns: 1fr; gap: .35rem; }
  .share-copy { flex-direction: column; }
  .share-copy button { width: 100%; }
  .ledger-filter-grid { grid-template-columns: 1fr; }
  .review-tabs { display: flex; width: 100%; }
  .review-tabs a { flex: 1; justify-content: center; text-align: center; }
  .review-card-heading { flex-direction: column; gap: .4rem; }
}
@media (max-width: 380px) {
  .brand-dual .brand small { display: none; }
  .brand-dual .brand-marks.dual .neutral-logo { width: 34px; height: 23px; }
  .brand-dual .brand-marks.dual .mwa-logo { width: 49px; height: 14px; }
}
@media (max-height: 520px) and (max-width: 760px) {
  .chapter-mode .header-inner { flex-wrap: wrap; }
  .chapter-mode header nav { position: static; width: 100%; order: 3; margin-left: 0; background: transparent; border: 0; box-shadow: none; padding: 0; }
  .chapter-mode header nav a { color: #fff; }
  .chapter-mode main { padding-bottom: 2rem; }
}
.print-only { display: none; }
.budget-section-nav { display:flex; gap:.6rem; flex-wrap:wrap; margin:1rem 0; }
.budget-section-nav a { padding:.5rem .8rem; border:1px solid var(--line); border-radius:6px; background:#fff; color:var(--raise-purple); }
.budget-section-nav a:hover, .budget-section-nav a:focus-visible { background:var(--raise-purple); color:#fff; }
.budget-save-bar { position:sticky; top:0; z-index:4; display:flex; align-items:center; gap:1rem; padding:.8rem; background:#fff; border:1px solid #ccd9dd; border-radius:8px; box-shadow:0 3px 12px #172d3b12; }
.budget-save-bar span { font-size:.9rem; }
.budget-amount { width:7rem; min-width:5rem; }
#chapter-plan small { display:block; }
#chapter-plan, #national-plan, #income-plan, #trustee-context, #trustee-decision { scroll-margin-top:5rem; margin-top:2rem; }
#national-plan td:first-child input, #income-plan td:first-child input { width:100%; min-width:12rem; }
@media(max-width:600px) { .budget-save-bar { flex-wrap:wrap; gap:.5rem; } .budget-save-bar button { width:100%; } }
@media print {
  @page { size: A4; margin: 15mm; }
  body { background: #fff; color: #172d3b; font-size: 10pt; }
  header nav, .utility-links, .budget-year-nav, .print-control, .actions, .danger-zone,
  details, form button, .copy-status { display: none !important; }
  header { position: static; box-shadow: none; }
  main { max-width: none; padding: 0; }
  .planning-workspace, .card, .budget-review, .budget-narrative { background: #fff; box-shadow: none; break-inside: avoid; }
  .cards { display: grid; grid-template-columns: repeat(3, 1fr); }
  table { width: 100%; font-size: 8pt; }
  tr, .timeline-item { break-inside: avoid; }
  input { border: 0; background: transparent; color: inherit; padding: 0; font: inherit; }
  .budget-narrative textarea { display: none; }
  .budget-national td input:not([type="hidden"]) { display: none; }
  .print-only { display: block !important; white-space: pre-wrap; }
  input[type="date"] { border-bottom: 1px solid #aaa; }
  a { color: inherit; text-decoration: none; }
}
`;

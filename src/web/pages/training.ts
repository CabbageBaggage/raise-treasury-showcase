import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Route, Ctx } from "../server.ts";
import { esc, banner, layout, table, TREASURER_NAV } from "../html.ts";
import { contextualBrand } from "../branding.ts";
import {
  TRAINING_TITLE,
  TRAINING_INTRO,
  TRAINING_SECTIONS,
  TRAINING_QUESTIONS,
  type TrainingSection,
  type TrainingExample,
} from "../../training/content.ts";
import {
  gradeAttempt,
  listCompletions,
  expiringSoon,
  importGoogleFormResponses,
  recordOverride,
  currentAcademicYear,
  normaliseAcademicYear,
  type GradeAttemptResult,
} from "../../domain/training.ts";
import { chapterNameFromDb, listChapterRecords } from "../../domain/chapters.ts";
import { membershipForUser } from "../../domain/chapter-memberships.ts";

/**
 * The training itself, and the register behind it.
 *
 * This page is the entire reason src/training/content.ts exists as data
 * rather than markup: everything below just walks TRAINING_SECTIONS and
 * TRAINING_QUESTIONS in order and renders them. If the training ever needs to
 * change, it changes there — never here.
 *
 * The gate this unlocks (`trainingGate` in src/domain/training.ts) is called
 * from the chapter portal's submit handler, not from this file.
 */

// ------------------------------------------------------------------ assets

const here = dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = join(here, "../../training/assets");

const ASSET_WHITELIST: ReadonlySet<string> = new Set(
  TRAINING_SECTIONS.flatMap((section) => (section.examples ?? []).map((example) => example.file)),
);

/**
 * The only door from a request path to a file on disk. A filename is never
 * joined onto ASSETS_DIR unless it is an exact match for one of the
 * `examples[].file` entries declared in src/training/content.ts — so
 * "../../../etc/passwd" (or any other filename not on that list) is rejected
 * before a path is ever built, not sanitised after the fact.
 */
export function resolveAssetPath(filename: string): string | undefined {
  if (!ASSET_WHITELIST.has(filename)) return undefined;
  return join(ASSETS_DIR, filename);
}

function assetContentType(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".webp")) return "image/webp";
  return "application/octet-stream";
}

function serveAsset(ctx: Ctx, filename: string): void {
  const path = resolveAssetPath(filename);
  if (path === undefined) {
    ctx.text("Not found", 404);
    return;
  }

  let data: Buffer;
  try {
    data = readFileSync(path);
  } catch {
    ctx.text("Not found", 404);
    return;
  }

  ctx.res.writeHead(200, {
    "content-type": assetContentType(filename),
    "cache-control": "public, max-age=31536000, immutable",
  });
  ctx.res.end(data);
}

// ------------------------------------------------------------------- style

const TRAINING_STYLE = `
<style>
.training-shell { max-width: 760px; margin: 0 auto; }
.training-progress { display: none; margin: 1.4rem 0 .8rem; }
.training-course.is-enhanced .training-progress { display: block; }
.training-progress-copy { display: flex; justify-content: space-between; gap: 1rem; margin-bottom: .45rem; color: var(--muted); font-size: .86rem; }
.training-progress-copy strong { color: var(--ink); }
.training-progress-track { height: 7px; overflow: hidden; border-radius: 99px; background: #dcecee; }
.training-progress-track span { display: block; width: 0; height: 100%; border-radius: inherit; background: linear-gradient(90deg, var(--raise-purple), var(--raise-red), var(--raise-orange)); transition: width .25s ease; }
.training-step { margin: 1rem 0; padding: clamp(1.2rem, 4vw, 2.1rem); border: 1px solid var(--line); border-radius: 18px; background: var(--panel); box-shadow: 0 12px 35px rgba(49, 68, 73, .07); }
.training-step h2 { margin: 0 0 .75rem; font-size: clamp(1.35rem, 4vw, 1.75rem); line-height: 1.2; }
.training-step > :last-child { margin-bottom: 0; }
.training-step-kicker { margin: 0 0 .55rem; color: var(--raise-purple); font-size: .78rem; font-weight: 800; letter-spacing: .08em; text-transform: uppercase; }
.training-intro { font-size: 1.04rem; }
.training-intro .course-shape { margin: 1.2rem 0 0; padding: .8rem 1rem; border-radius: 12px; background: #eef9fa; color: var(--muted); }
.training-course.is-enhanced .training-step { display: none; }
.training-course.is-enhanced .training-step.is-current { display: block; animation: training-in .2s ease-out; }
@keyframes training-in { from { opacity: .35; transform: translateY(5px); } to { opacity: 1; transform: none; } }
.training-section ul { padding-left: 1.25rem; }
.training-section li + li { margin-top: .35rem; }
.examples { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: .9rem; margin: 1rem 0; }
.example { margin: 0; border: 1px solid var(--line); border-radius: 12px; overflow: hidden; background: var(--panel); }
.example img { display: block; width: 100%; height: auto; border-bottom: 1px solid var(--line); }
.example figcaption { padding: .6rem .8rem; }
.example figcaption p { margin: .4rem 0 0; font-size: .85rem; color: var(--muted); }
.question { padding: 0; margin: 0; border: 0; }
.question legend { width: 100%; padding: 0; margin-bottom: 1rem; font-size: clamp(1.18rem, 3.4vw, 1.42rem); font-weight: 750; line-height: 1.35; white-space: normal; }
.option { display: flex; gap: .7rem; align-items: flex-start; margin: .65rem 0; padding: .8rem .9rem; border: 1px solid var(--line); border-radius: 12px; font-weight: 400; cursor: pointer; transition: border-color .15s, background .15s; }
.option:hover { border-color: var(--raise-blue); background: #f7fcfd; }
.option:has(input:checked) { border-color: var(--raise-purple); background: #faf5fa; box-shadow: 0 0 0 1px var(--raise-purple); }
.option input { width: auto; margin-top: .25rem; accent-color: var(--raise-purple); }
.question-feedback { min-height: 0; margin: .85rem 0 0; padding: .8rem .9rem; border-radius: 10px; }
.question-feedback:empty { display: none; }
.question-feedback.correct { color: var(--ok); background: #edf8f1; }
.question-feedback.incorrect { color: var(--bad); background: #fff1f3; }
.training-actions { display: flex; align-items: center; justify-content: flex-end; gap: .65rem; margin-top: 1.35rem; }
.training-actions .back { margin-right: auto; color: var(--muted); background: transparent; border-color: transparent; }
.training-actions button[disabled] { opacity: .45; cursor: not-allowed; }
.training-hint { margin-top: .9rem; color: var(--muted); font-size: .88rem; }
.training-review { text-align: center; padding-block: clamp(1.7rem, 6vw, 3rem); }
.training-review-mark { display: grid; place-items: center; width: 54px; height: 54px; margin: 0 auto 1rem; border-radius: 50%; color: #fff; background: var(--raise-purple); font-size: 1.55rem; }
ul.review { list-style: none; margin: 0; padding: 0; }
ul.review li { border: 1px solid var(--line); border-radius: 8px; padding: .7rem 1rem; margin: .6rem 0; }
@media (max-width: 620px) {
  .training-shell { margin-inline: -.35rem; }
  .training-step { border-radius: 15px; padding: 1.15rem; }
  .examples { grid-template-columns: 1fr; }
  .training-actions { align-items: stretch; flex-wrap: wrap; }
  .training-actions button:not(.back) { flex: 1; }
}
@media (prefers-reduced-motion: reduce) { .training-course.is-enhanced .training-step.is-current { animation: none; } }
</style>
`;

// -------------------------------------------------------------- rendering

function renderBody(lines: readonly string[]): string {
  const parts: string[] = [];
  let bullets: string[] = [];
  const flush = () => {
    if (bullets.length > 0) {
      parts.push(`<ul>${bullets.map((item) => `<li>${esc(item)}</li>`).join("")}</ul>`);
      bullets = [];
    }
  };
  for (const line of lines) {
    if (line.startsWith("- ")) {
      bullets.push(line.slice(2));
    } else {
      flush();
      parts.push(`<p>${esc(line)}</p>`);
    }
  }
  flush();
  return parts.join("");
}

function renderExamples(examples: readonly TrainingExample[] | undefined): string {
  if (examples === undefined || examples.length === 0) return "";
  const cards = examples
    .map(
      (example) => `
        <figure class="example ${example.valid ? "valid" : "invalid"}">
          <img src="/training/assets/${encodeURIComponent(example.file)}" alt="${esc(example.caption)}" loading="lazy">
          <figcaption>
            <span class="pill ${example.valid ? "ok" : "bad"}">${example.valid ? "Valid" : "Not valid"}</span>
            <p>${esc(example.caption)}</p>
          </figcaption>
        </figure>`,
    )
    .join("");
  return `<div class="examples">${cards}</div>`;
}

function renderSection(section: TrainingSection, index: number): string {
  return `
    <section class="training-step training-section" data-training-step data-step-kind="lesson" data-step-label="Lesson ${index + 1} of ${TRAINING_SECTIONS.length}">
      <p class="training-step-kicker">Lesson ${index + 1} of ${TRAINING_SECTIONS.length}</p>
      <h2>${esc(section.title)}</h2>
      ${renderBody(section.body)}
      ${renderExamples(section.examples)}
      <div class="training-actions">
        <button class="back" type="button" data-training-back>&larr; Back</button>
        <button type="button" data-training-next>Continue</button>
      </div>
    </section>
  `;
}

function renderQuestion(question: (typeof TRAINING_QUESTIONS)[number], index: number, priorAnswer: string | undefined): string {
  const options = question.options
    .map(
      (option) => `
        <label class="option">
          <input type="radio" name="q_${esc(question.id)}" value="${esc(option.key)}"${
            priorAnswer === option.key ? " checked" : ""
          } required>
          <span><strong>${esc(option.key)}.</strong> ${esc(option.text)}</span>
        </label>`,
    )
    .join("");
  return `
    <section class="training-step question-step" data-training-step data-step-kind="question" data-step-label="Question ${index + 1} of ${TRAINING_QUESTIONS.length}">
      <p class="training-step-kicker">Question ${index + 1} of ${TRAINING_QUESTIONS.length}</p>
      <fieldset class="question" data-training-question>
        <legend>${esc(question.prompt)}</legend>
        ${options}
        <p class="question-feedback" data-training-feedback aria-live="polite"></p>
      </fieldset>
      <div class="training-actions">
        <button class="back" type="button" data-training-back>&larr; Back</button>
        <button type="button" data-training-check>Check answer</button>
        <button type="button" data-training-next disabled>Continue</button>
      </div>
    </section>
  `;
}

function chapterSelect(ctx: Ctx, selectedId: string): string {
  const options = listChapterRecords(ctx.db, { includeClosed: false }).map(
    (chapter) => `<option value="${esc(chapter.id)}"${chapter.id === selectedId ? " selected" : ""}>${esc(chapter.name)}</option>`,
  ).join("");
  return `
    <select id="training-chapter" name="chapterId" required>
      <option value="">— select —</option>
      ${options}
    </select>
  `;
}

// ---------------------------------------------------------------- the form

type FormPageOptions = {
  readonly message?: string;
  readonly values?: Readonly<Record<string, string>>;
};

function trainingFormPage(ctx: Ctx, options: FormPageOptions = {}): void {
  const signedLeader = ctx.identity?.role === "chapter_leader" && ctx.identity.userId !== undefined;
  if (!signedLeader) {
    ctx.html(layout({ title: "Training", body: banner("bad", `<p>Sign in through your personal chapter invitation before taking expense training.</p>`), brand: contextualBrand(ctx) }), 403);
    return;
  }
  const requestedChapter = options.values?.["chapterId"] ?? ctx.query.get("chapter") ?? "";
  const membership = signedLeader ? membershipForUser(ctx.db, ctx.identity!.userId!, requestedChapter) : undefined;
  if (membership === undefined) {
    ctx.html(layout({ title: "Training", body: banner("bad", `<p>This training link is not for one of your approved chapter memberships.</p>`), brand: contextualBrand(ctx) }), 403);
    return;
  }
  const email = signedLeader ? ctx.identity!.email : options.values?.["email"] ?? ctx.query.get("email") ?? "";
  const name = signedLeader ? ctx.identity!.name : options.values?.["name"] ?? "";
  const chapterId = membership?.chapterId ?? requestedChapter;

  const courseStepsHtml = TRAINING_SECTIONS.map((section, sectionIndex) => {
    const lesson = renderSection(section, sectionIndex);
    const questions = TRAINING_QUESTIONS.flatMap((question, questionIndex) =>
      question.sectionId === section.id
        ? [renderQuestion(question, questionIndex, options.values?.[`q_${question.id}`])]
        : [],
    ).join("");
    return `${lesson}${questions}`;
  }).join("");

  const errorBanner = options.message !== undefined ? banner("bad", `<p>${esc(options.message)}</p>`) : "";

  ctx.html(
    layout({
      title: TRAINING_TITLE,
      subtitle: "A short, guided introduction to making a valid expense claim.",
      brand: contextualBrand(ctx, chapterId),
      body: `
        ${TRAINING_STYLE}
        ${errorBanner}
        <div class="training-shell">
          <form method="post" action="/training" class="training-course" data-training-course>
            <div class="training-progress" aria-hidden="true">
              <div class="training-progress-copy"><strong data-training-progress-label>Getting started</strong><span data-training-progress-count></span></div>
              <div class="training-progress-track"><span data-training-progress-bar></span></div>
            </div>

            <section class="training-step training-intro" data-training-step data-step-kind="intro" data-step-label="Getting started">
              <p class="training-step-kicker">Welcome</p>
              <h2>Learn what a good expense claim looks like</h2>
              ${TRAINING_INTRO.map((paragraph) => `<p>${esc(paragraph)}</p>`).join("")}
              <p class="course-shape">Five short lessons · 16 quick questions · feedback as you go</p>
              <div class="training-actions"><button type="button" data-training-next>Start training</button></div>
            </section>

            <section class="training-step training-details" data-training-step data-step-kind="details" data-step-label="Your details">
              <p class="training-step-kicker">Before you begin</p>
              <h2>Check your membership</h2>
              <p><strong>${esc(name || email)}</strong><br>${esc(email)}<br>${esc(membership.chapterName)}</p><input type="hidden" name="chapterId" value="${esc(chapterId)}">
              <div class="training-actions">
                <button class="back" type="button" data-training-back>&larr; Back</button>
                <button type="button" data-training-next>Continue</button>
              </div>
            </section>

            ${courseStepsHtml}

            <section class="training-step training-review" data-training-step data-step-kind="review" data-step-label="Ready to finish">
              <div class="training-review-mark" aria-hidden="true">✓</div>
              <p class="training-step-kicker">All done</p>
              <h2>You’re ready to submit expenses confidently</h2>
              <p>We’ll save your completion and unlock expense submissions for 365 days.</p>
              <div class="training-actions">
                <button class="back" type="button" data-training-back>&larr; Back</button>
                <button type="submit">Finish training</button>
              </div>
            </section>
          </form>
        </div>
        <script type="module" src="/assets/training.js"></script>
      `,
    }),
  );
}

async function submitTraining(ctx: Ctx): Promise<void> {
  const form = await ctx.form();

  try {
    const signedLeader = ctx.identity?.role === "chapter_leader" && ctx.identity.userId !== undefined;
    const submittedChapter = (form["chapterId"] ?? "").trim();
    const membership = signedLeader ? membershipForUser(ctx.db, ctx.identity!.userId!, submittedChapter) : undefined;
    if (signedLeader && membership === undefined) throw new Error("This training link is not for one of your approved chapters.");
    const email = signedLeader ? ctx.identity!.email : (form["email"] ?? "").trim();
    const name = signedLeader ? ctx.identity!.name : (form["name"] ?? "").trim();
    const chapterId = membership?.chapterId ?? submittedChapter;
    if (email === "") throw new Error("Your email is required.");
    if (name === "") throw new Error("Your full name is required.");

    const answers: Record<string, string> = {};
    for (const question of TRAINING_QUESTIONS) {
      const value = form[`q_${question.id}`];
      if (value !== undefined) answers[question.id] = value;
    }

    const result = gradeAttempt(ctx.db, {
      email,
      name,
      ...(chapterId !== "" ? { chapterId } : {}),
      answers,
    });

    renderResultPage(ctx, email, chapterId, result);
  } catch (error) {
    trainingFormPage(ctx, { message: error instanceof Error ? error.message : String(error), values: form });
  }
}

function renderResultPage(ctx: Ctx, email: string, chapterId: string, result: GradeAttemptResult): void {
  const retryUrl = `/training${chapterId !== "" ? `?chapter=${encodeURIComponent(chapterId)}` : ""}`;

  const wrongItems = result.results
    .filter((question) => !question.correct)
    .map(
      (question) => `
        <li>
          <p><strong>${esc(question.prompt)}</strong></p>
          <p class="muted">Correct answer: ${esc(question.correctAnswer)}. ${esc(question.explanation)}</p>
        </li>`,
    )
    .join("");

  const summary = result.passed
    ? banner(
        "ok",
        `<p><strong>You’re ready to submit expenses.</strong></p>
         <p>Your training is valid for 365 days, until
         <strong>${esc(result.expiresOn ?? "")}</strong>. You can now submit expense claims.</p>`,
      )
    : banner(
        "bad",
        `<p><strong>Not yet — ${result.correct}/${result.total} (need ${result.passMark}/${result.total}).</strong></p>
         <p>No completion was recorded. Have a look at the questions below and try again — there is no limit on retries.</p>`,
      );

  ctx.html(
    layout({
      title: "Training result",
      brand: contextualBrand(ctx, chapterId),
      body: `
        ${TRAINING_STYLE}
        ${summary}
        ${wrongItems !== "" ? `<h2>Questions to review</h2><ul class="review">${wrongItems}</ul>` : ""}
        <p class="actions">${result.passed && chapterId !== "" ? `<a class="button" href="/chapter/${encodeURIComponent(chapterId)}">Open chapter portal</a>` : `<a href="${esc(retryUrl)}">&larr; Retake the training</a>`}</p>
      `,
    }),
  );
}

// ------------------------------------------------------------------ register

function registerBody(ctx: Ctx, message?: { readonly kind: "ok" | "bad"; readonly text: string }): string {
  const completions = listCompletions(ctx.db);
  const soon = expiringSoon(ctx.db, 30);

  const rows = completions.map((completion) => [
    esc(completion.email),
    esc(completion.name),
    esc(completion.chapterId !== undefined ? chapterNameFromDb(ctx.db,completion.chapterId) : "—"),
    esc(completion.academicYear),
    esc(completion.expiresOn),
    esc(completion.source),
    esc(completion.score),
  ]);

  const soonRows = soon.map((completion) => [esc(completion.email), esc(completion.academicYear), esc(completion.expiresOn)]);

  const chapterOptions = listChapterRecords(ctx.db, { includeClosed: false }).map((chapter) => `<option value="${esc(chapter.id)}">${esc(chapter.name)}</option>`).join("");

  return `
    ${message !== undefined ? banner(message.kind, `<p>${esc(message.text)}</p>`) : ""}

    <h2>Expiring within 30 days</h2>
    ${table(["Email", "Academic year", "Expires"], soonRows)}

    <h2>All completions</h2>
    ${table(["Email", "Name", "Chapter", "Academic year", "Expires", "Source", "Score"], rows)}

    <h2>Import Google Form responses</h2>
    <p class="muted">
      Paste the exported CSV below. Columns are matched by header name, so a reordered export is fine.
      An unrecognised chapter is reported and skipped rather than aborting the whole file.
    </p>
    <form method="post" action="/training/register/import">
      <textarea name="csv" placeholder="Timestamp,Email,Full Name (as on your bank account),Which Raise chapter (or national account) are you associated with?,What academic year are you completing this in?,Score"></textarea>
      <p class="actions"><button type="submit">Import</button></p>
    </form>

    <h2>Record a manual override</h2>
    <p class="muted">For anyone who completed training some other way. Always needs a reason — this bypasses grading entirely.</p>
    <form method="post" action="/training/register/override">
      <label>Email</label>
      <input type="email" name="email" required>

      <label>Name</label>
      <input name="name">

      <label>Chapter</label>
      <select name="chapterId">
        <option value="">— none / national —</option>
        ${chapterOptions}
      </select>

      <label>Academic year (blank = current, ${esc(currentAcademicYear())})</label>
      <input name="academicYear" placeholder="2025/26">

      <label>Reason</label>
      <textarea name="reason" required></textarea>

      <p class="actions"><button type="submit">Record override</button></p>
    </form>
  `;
}

function renderRegisterPage(ctx: Ctx, message?: { readonly kind: "ok" | "bad"; readonly text: string }, status = 200): void {
  ctx.html(
    layout({
      title: "Training register",
      nav: TREASURER_NAV,
      subtitle: "Who has completed expense training, for which year, and where the record came from.",
      body: registerBody(ctx, message),
    }),
    status,
  );
}

async function importHandler(ctx: Ctx): Promise<void> {
  const form = await ctx.form();
  const csv = form["csv"] ?? "";

  try {
    const result = importGoogleFormResponses(ctx.db, csv);
    const skippedText =
      result.skipped.length > 0
        ? ` Skipped ${result.skipped.length}: ${result.skipped.map((skip) => `row ${skip.row} (${skip.reason})`).join("; ")}`
        : "";
    renderRegisterPage(ctx, {
      kind: result.skipped.length > 0 ? "bad" : "ok",
      text: `Imported ${result.imported}, updated ${result.updated}.${skippedText}`,
    });
  } catch (error) {
    renderRegisterPage(ctx, { kind: "bad", text: error instanceof Error ? error.message : String(error) }, 400);
  }
}

async function overrideHandler(ctx: Ctx): Promise<void> {
  const form = await ctx.form();

  try {
    const email = (form["email"] ?? "").trim();
    const reason = (form["reason"] ?? "").trim();
    const chapterId = (form["chapterId"] ?? "").trim();
    const academicYearRaw = (form["academicYear"] ?? "").trim();
    if (email === "") throw new Error("An email is required.");
    if (reason === "") throw new Error("A reason is required.");

    recordOverride(ctx.db, {
      email,
      name: (form["name"] ?? "").trim(),
      ...(chapterId !== "" ? { chapterId } : {}),
      ...(academicYearRaw !== "" ? { academicYear: normaliseAcademicYear(academicYearRaw) ?? academicYearRaw } : {}),
      reason,
      recordedBy: ctx.actor ?? "",
    });

    renderRegisterPage(ctx, { kind: "ok", text: `Override recorded for ${email}.` });
  } catch (error) {
    renderRegisterPage(ctx, { kind: "bad", text: error instanceof Error ? error.message : String(error) }, 400);
  }
}

// ---------------------------------------------------------------- routes

export const trainingRoutes: readonly Route[] = [
  { method: "GET", path: "/training", access: "chapter_member", handle: (ctx) => trainingFormPage(ctx) },
  { method: "POST", path: "/training", access: "chapter_member", handle: (ctx) => submitTraining(ctx) },
  {
    method: "GET",
    path: "/training/assets/:file",
    access: "public",
    handle: (ctx) => serveAsset(ctx, ctx.params["file"] ?? ""),
  },
  { method: "GET", path: "/training/register", access: "treasurer", handle: (ctx) => renderRegisterPage(ctx) },
  { method: "POST", path: "/training/register/import", access: "treasurer", handle: (ctx) => importHandler(ctx) },
  { method: "POST", path: "/training/register/override", access: "treasurer", handle: (ctx) => overrideHandler(ctx) },
];

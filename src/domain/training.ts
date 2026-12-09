import type { Db } from "../db/index.ts";
import { nowIso } from "../db/index.ts";
import { financialYearOf, financialYearStart, financialYearEnd, isRealDate, type IsoDate } from "../core/dates.ts";
import { parseCsv, HeaderIndex, isBlankRow } from "../core/csv.ts";
import { resolveChapter } from "./chapters.ts";
import { TRAINING_QUESTIONS, TRAINING_TOTAL_QUESTIONS } from "../training/content.ts";
import { activateMembershipFromTraining } from "./chapter-memberships.ts";

/**
 * The training register: nobody submits an expense claim without current
 * expense training on file.
 *
 * "Current" means completed for the academic year that is running right now,
 * where the academic year is exactly RAISE's financial year (1 Aug – 31 Jul)
 * — see src/core/dates.ts's financialYearOf/financialYearStart/financialYearEnd,
 * which this file leans on rather than reimplementing.
 *
 * Every write goes through `writeCompletion`, which upserts on
 * (email, academic_year) — the same unique index the schema enforces — so a
 * second pass at the same person/year (a retake, a re-import, a correction)
 * updates the one row rather than creating a duplicate.
 *
 * Email identity is normalised (trimmed, lower-cased) at every read and every
 * write, because the same person shows up as "Bob@Example.com" in one Google
 * Form response and "bob@example.com " in another.
 */

// ------------------------------------------------------------------- types

export type TrainingSource = "in_app" | "google_form_import" | "treasurer_override";

export type TrainingCompletion = {
  readonly id: number;
  readonly email: string;
  readonly name: string;
  readonly chapterId: string | undefined;
  readonly academicYear: string;
  readonly completedOn: IsoDate;
  readonly expiresOn: IsoDate;
  readonly source: TrainingSource;
  readonly score: string;
  readonly notes: string;
  readonly recordedAt: string;
};

export type TrainingAttempt = {
  readonly id: number;
  readonly email: string;
  readonly chapterId: string | undefined;
  readonly academicYear: string;
  readonly attemptedAt: string;
  readonly correct: number;
  readonly total: number;
  readonly passed: boolean;
};

export type QuestionResult = {
  readonly id: string;
  readonly sectionId: string;
  readonly prompt: string;
  readonly yourAnswer: string | undefined;
  readonly correctAnswer: string;
  readonly correct: boolean;
  readonly explanation: string;
};

export type GradeAttemptInput = {
  readonly email: string;
  readonly name?: string;
  readonly chapterId?: string;
  /** Question id -> selected option key. */
  readonly answers: Readonly<Record<string, string>>;
};

export type GradeAttemptResult = {
  readonly passed: boolean;
  readonly correct: number;
  readonly total: number;
  readonly passMark: number;
  readonly academicYear: string;
  readonly expiresOn: IsoDate | undefined;
  readonly results: readonly QuestionResult[];
};

export type RecordExternalCompletionInput = {
  readonly email: string;
  readonly name?: string;
  readonly chapterId?: string;
  /** Defaults to the current academic year. */
  readonly academicYear?: string;
  /** Defaults to the start of the academic year, when the source has no date. */
  readonly completedOn?: IsoDate;
  readonly score?: string;
  readonly notes?: string;
};

export type RecordOverrideInput = {
  readonly email: string;
  readonly name?: string;
  readonly chapterId?: string;
  /** Defaults to the current academic year. */
  readonly academicYear?: string;
  readonly reason: string;
  readonly recordedBy?: string;
};

export type CompletionFilter = {
  readonly academicYear?: string;
  readonly chapterId?: string;
};

export type ImportSkip = { readonly row: number; readonly reason: string };

export type ImportResult = {
  readonly imported: number;
  readonly updated: number;
  readonly skipped: readonly ImportSkip[];
};

export type TrainingGateResult = {
  readonly allowed: boolean;
  readonly reason?: string;
  readonly trainingUrl: string;
};

// ------------------------------------------------------------- academic year

/**
 * "2025/26" as of `today` (defaults to now) — the academic year is exactly
 * RAISE's financial year, per the training form's own wording ("the academic
 * year will be taken as from the 1st August of each year").
 */
export function currentAcademicYear(today?: IsoDate): string {
  return financialYearOf(today ?? nowIso().slice(0, 10));
}

const ACADEMIC_YEAR_RE = /^\d{4}\/\d{2}$/;

/**
 * Accepts the canonical "2025/26", the Google Form's short "25/26", or a
 * bare "2025", and returns the canonical form. Returns undefined (never
 * throws) for anything else, so a mis-typed form response can be reported as
 * a skipped row instead of aborting the whole import.
 */
export function normaliseAcademicYear(raw: string): string | undefined {
  const trimmed = raw.trim();

  const full = /^(\d{4})\/(\d{2})$/.exec(trimmed);
  if (full !== null) {
    const startYear = full[1] ?? "";
    return `${startYear}/${String((Number(startYear) + 1) % 100).padStart(2, "0")}`;
  }

  const short = /^(\d{2})\/(\d{2})$/.exec(trimmed);
  if (short !== null) {
    const startYear = 2000 + Number(short[1] ?? "0");
    return `${startYear}/${String((startYear + 1) % 100).padStart(2, "0")}`;
  }

  const bare = /^(\d{4})$/.exec(trimmed);
  if (bare !== null) {
    const startYear = bare[1] ?? "";
    return `${startYear}/${String((Number(startYear) + 1) % 100).padStart(2, "0")}`;
  }

  return undefined;
}

// ------------------------------------------------------------------ identity

function normaliseEmail(value: string): string {
  return value.trim().toLowerCase();
}

// --------------------------------------------------------------- pass mark

/** Reads `training.pass_mark`; absent means "all of them", the house norm. */
function trainingPassMark(db: Db): number {
  const row = db.prepare(`SELECT value FROM settings WHERE key = 'training.pass_mark'`).get() as
    | { value?: string }
    | undefined;
  if (row?.value === undefined) return TRAINING_TOTAL_QUESTIONS;
  const parsed = Number.parseInt(row.value, 10);
  return Number.isInteger(parsed) ? parsed : TRAINING_TOTAL_QUESTIONS;
}

// -------------------------------------------------------------------- rows

type RawCompletionRow = {
  id: number;
  email: string;
  name: string;
  chapterId: string | null;
  academicYear: string;
  completedOn: string;
  expiresOn: string;
  source: string;
  score: string;
  notes: string;
  recordedAt: string;
};

const COMPLETION_COLUMNS = `
  id, email, name, chapter_id AS chapterId, academic_year AS academicYear, completed_on AS completedOn,
  expires_on AS expiresOn, source, score, notes, recorded_at AS recordedAt
`;

function mapCompletionRow(row: RawCompletionRow): TrainingCompletion {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    chapterId: row.chapterId ?? undefined,
    academicYear: row.academicYear,
    completedOn: row.completedOn,
    expiresOn: row.expiresOn,
    source: row.source as TrainingSource,
    score: row.score,
    notes: row.notes,
    recordedAt: row.recordedAt,
  };
}

// ------------------------------------------------------------------ lookups

export function getCompletion(db: Db, email: string, academicYear?: string): TrainingCompletion | undefined {
  const normalisedEmail = normaliseEmail(email);
  const year = academicYear ?? currentAcademicYear();
  const row = db
    .prepare(`SELECT ${COMPLETION_COLUMNS} FROM training_completions WHERE email = ? AND academic_year = ?`)
    .get(normalisedEmail, year) as unknown as RawCompletionRow | undefined;
  return row === undefined ? undefined : mapCompletionRow(row);
}

/** The most recent completion on file for this email, any year. */
function mostRecentCompletion(db: Db, email: string): TrainingCompletion | undefined {
  const normalisedEmail = normaliseEmail(email);
  const row = db
    .prepare(
      `SELECT ${COMPLETION_COLUMNS} FROM training_completions WHERE email = ? ORDER BY expires_on DESC LIMIT 1`,
    )
    .get(normalisedEmail) as unknown as RawCompletionRow | undefined;
  return row === undefined ? undefined : mapCompletionRow(row);
}

export function listCompletions(db: Db, filter: CompletionFilter = {}): TrainingCompletion[] {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter.academicYear !== undefined) {
    clauses.push("academic_year = ?");
    params.push(filter.academicYear);
  }
  if (filter.chapterId !== undefined) {
    clauses.push("chapter_id = ?");
    params.push(filter.chapterId);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .prepare(`SELECT ${COMPLETION_COLUMNS} FROM training_completions ${where} ORDER BY expires_on DESC, email ASC`)
    .all(...params) as unknown as RawCompletionRow[];
  return rows.map(mapCompletionRow);
}

/** Completions expiring within the next `withinDays` days (not yet expired). */
export function expiringSoon(db: Db, withinDays: number): TrainingCompletion[] {
  const today = nowIso().slice(0, 10);
  const cutoff = addDaysIso(today, withinDays);
  const rows = db
    .prepare(
      `SELECT ${COMPLETION_COLUMNS} FROM training_completions
       WHERE expires_on >= ? AND expires_on <= ? ORDER BY expires_on ASC`,
    )
    .all(today, cutoff) as unknown as RawCompletionRow[];
  return rows.map(mapCompletionRow);
}

export function hasCurrentTraining(db: Db, email: string, on?: IsoDate): boolean {
  const asOf = on ?? nowIso().slice(0, 10);
  const completion = mostRecentCompletion(db, email);
  return completion !== undefined && completion.expiresOn >= asOf;
}

function addDaysIso(iso: IsoDate, days: number): IsoDate {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

// -------------------------------------------------------------------- write

type WriteCompletionInput = {
  readonly email: string;
  readonly name: string;
  readonly chapterId: string | undefined;
  readonly academicYear: string;
  readonly completedOn: IsoDate;
  readonly source: TrainingSource;
  readonly score: string;
  readonly notes: string;
};

function writeCompletion(db: Db, input: WriteCompletionInput): number {
  const email = normaliseEmail(input.email);
  if (email === "") throw new Error("A training completion needs an email address.");
  if (!ACADEMIC_YEAR_RE.test(input.academicYear)) {
    throw new Error(`Invalid academic year ${JSON.stringify(input.academicYear)}; expected the form "2025/26".`);
  }
  const expiresOn = addDaysIso(input.completedOn, 365);

  db.prepare(
    `INSERT INTO training_completions
       (email, name, chapter_id, academic_year, completed_on, expires_on, source, score, notes, recorded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(email, academic_year) DO UPDATE SET
       name = excluded.name,
       chapter_id = excluded.chapter_id,
       completed_on = excluded.completed_on,
       expires_on = excluded.expires_on,
       source = excluded.source,
       score = excluded.score,
       notes = excluded.notes,
       recorded_at = excluded.recorded_at`,
  ).run(
    email,
    input.name,
    input.chapterId ?? null,
    input.academicYear,
    input.completedOn,
    expiresOn,
    input.source,
    input.score,
    input.notes,
    nowIso(),
  );
  const completion = getCompletion(db, email, input.academicYear);
  if (completion === undefined) throw new Error("Training completion could not be read back.");
  if (input.chapterId !== undefined) {
    activateMembershipFromTraining(db, email, input.chapterId, completion.id, `${input.completedOn}T00:00:00.000Z`);
  }
  return completion.id;
}

/** For the CSV import — an earlier form-based version of the training has responses pre-dating this app. */
export function recordExternalCompletion(db: Db, input: RecordExternalCompletionInput): void {
  writeCompletion(db, {
    email: input.email,
    name: input.name ?? "",
    chapterId: input.chapterId,
    academicYear: input.academicYear ?? currentAcademicYear(),
    completedOn: input.completedOn ?? nowIso().slice(0, 10),
    source: "google_form_import",
    score: input.score ?? "",
    notes: input.notes ?? "",
  });
}

/** For the treasurer — always carries a reason, because it bypasses grading entirely. */
export function recordOverride(db: Db, input: RecordOverrideInput): void {
  if (input.reason.trim() === "") throw new Error("A training override must record a reason.");
  const notes =
    input.recordedBy !== undefined && input.recordedBy.trim() !== ""
      ? `${input.reason.trim()} (recorded by ${input.recordedBy.trim()})`
      : input.reason.trim();

  writeCompletion(db, {
    email: input.email,
    name: input.name ?? "",
    chapterId: input.chapterId,
    academicYear: input.academicYear ?? currentAcademicYear(),
    completedOn: nowIso().slice(0, 10),
    source: "treasurer_override",
    score: "",
    notes,
  });
}

// ----------------------------------------------------------------- grading

export function gradeAttempt(db: Db, input: GradeAttemptInput): GradeAttemptResult {
  const email = normaliseEmail(input.email);
  if (email === "") throw new Error("A training attempt needs an email address.");

  const passMark = trainingPassMark(db);
  const results: QuestionResult[] = TRAINING_QUESTIONS.map((question) => {
    const yourAnswer = input.answers[question.id];
    return {
      id: question.id,
      sectionId: question.sectionId,
      prompt: question.prompt,
      yourAnswer,
      correctAnswer: question.answer,
      correct: yourAnswer !== undefined && yourAnswer === question.answer,
      explanation: question.explanation,
    };
  });

  const correct = results.filter((result) => result.correct).length;
  const total = TRAINING_QUESTIONS.length;
  const passed = correct >= passMark;
  const academicYear = currentAcademicYear();

  db.prepare(
    `INSERT INTO training_attempts (email, chapter_id, academic_year, attempted_at, correct, total, passed, answers_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(email, input.chapterId ?? null, academicYear, nowIso(), correct, total, passed ? 1 : 0, JSON.stringify(input.answers));

  let expiresOn: IsoDate | undefined;
  if (passed) {
    writeCompletion(db, {
      email,
      name: input.name ?? "",
      chapterId: input.chapterId,
      academicYear,
      completedOn: nowIso().slice(0, 10),
      source: "in_app",
      score: `${correct}/${total}`,
      notes: "",
    });
    expiresOn = addDaysIso(nowIso().slice(0, 10), 365);
  }

  return { passed, correct, total, passMark, academicYear, expiresOn, results };
}

// --------------------------------------------------------------- CSV import

const US_TIMESTAMP_RE = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/;

/** Google's form "Timestamp" column is US M/D/YYYY, unlike the Co-op's DD/MM/YYYY. */
function parseGoogleFormTimestamp(input: string): IsoDate | undefined {
  const match = US_TIMESTAMP_RE.exec(input.trim());
  if (match === null) return undefined;
  const month = match[1] ?? "";
  const day = match[2] ?? "";
  const year = match[3] ?? "";
  const iso = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  return isRealDate(iso) ? iso : undefined;
}

const IDENTITY_COLUMNS = [
  "Email",
  "Full Name (as on your bank account)",
  "Which Raise chapter (or national account) are you associated with?",
  "What academic year are you completing this in?",
] as const;

/**
 * A form-based version of the training can have responses going back to
 * before this app existed; those people should not have to retake it. Parsed
 * strictly by header name — the form's column order is not something we
 * control — and an unknown chapter is skipped (with a reason) rather than
 * aborting the whole file.
 */
export function importGoogleFormResponses(db: Db, csvText: string): ImportResult {
  const rows = parseCsv(csvText);
  if (rows.length === 0) return { imported: 0, updated: 0, skipped: [] };

  const headerRow = rows[0]!;
  const header = new HeaderIndex(headerRow);
  header.requireAll(IDENTITY_COLUMNS);

  let imported = 0;
  let updated = 0;
  const skipped: ImportSkip[] = [];

  for (let index = 1; index < rows.length; index += 1) {
    const row = rows[index]!;
    if (isBlankRow(row)) continue;
    const rowNumber = index + 1; // 1-based, counting the header row

    const emailRaw = header.require(row, "Email");
    const email = normaliseEmail(emailRaw);
    if (email === "") {
      skipped.push({ row: rowNumber, reason: "Missing email." });
      continue;
    }

    const chapterRaw = header.require(row, "Which Raise chapter (or national account) are you associated with?");
    const chapterId = resolveChapter(chapterRaw);
    if (chapterId === undefined) {
      skipped.push({ row: rowNumber, reason: `Unrecognised chapter ${JSON.stringify(chapterRaw)}.` });
      continue;
    }

    const academicYearRaw = header.require(row, "What academic year are you completing this in?");
    const academicYear = normaliseAcademicYear(academicYearRaw);
    if (academicYear === undefined) {
      skipped.push({ row: rowNumber, reason: `Unrecognised academic year ${JSON.stringify(academicYearRaw)}.` });
      continue;
    }

    const name = header.require(row, "Full Name (as on your bank account)");
    const timestamp = header.optional(row, "Timestamp");
    const score = header.optional(row, "Score");
    const completedOn =
      (timestamp !== "" ? parseGoogleFormTimestamp(timestamp) : undefined) ?? financialYearStart(academicYear);

    const alreadyExisted = getCompletion(db, email, academicYear) !== undefined;
    recordExternalCompletion(db, {
      email,
      name,
      chapterId,
      academicYear,
      completedOn,
      score,
      notes: `Imported from Google Form response, row ${rowNumber}.`,
    });

    if (alreadyExisted) updated += 1;
    else imported += 1;
  }

  return { imported, updated, skipped };
}

// -------------------------------------------------------------------- gate

function buildTrainingUrl(email: string | undefined, chapterId: string | undefined): string {
  const params = new URLSearchParams();
  if (email !== undefined && email.trim() !== "") params.set("email", email.trim());
  if (chapterId !== undefined && chapterId.trim() !== "") params.set("chapter", chapterId.trim());
  const query = params.toString();
  return query === "" ? "/training" : `/training?${query}`;
}

/**
 * The single gate the claim form calls. Refuses an unknown email, refuses an
 * expired completion, allows a current one — and always hands back a
 * `trainingUrl` prefilled with whatever identity we were given, so a refused
 * requester lands straight on a form ready to submit.
 */
export function trainingGate(db: Db, email: string | undefined, chapterId?: string): TrainingGateResult {
  const trainingUrl = buildTrainingUrl(email, chapterId);
  const normalisedEmail = normaliseEmail(email ?? "");

  if (normalisedEmail === "") {
    return { allowed: false, reason: "Add your email so we can check your expense training.", trainingUrl };
  }

  const latest = mostRecentCompletion(db, normalisedEmail);
  if (latest === undefined) {
    return {
      allowed: false,
      reason: `No expense training on file for ${normalisedEmail}. Complete it to unlock claims.`,
      trainingUrl,
    };
  }

  const today = nowIso().slice(0, 10);
  if (latest.expiresOn < today) {
    return {
      allowed: false,
      reason:
        `Expense training for ${normalisedEmail} expired on ${latest.expiresOn} ` +
        `(academic year ${latest.academicYear}) — please retake it.`,
      trainingUrl,
    };
  }

  return { allowed: true, trainingUrl };
}

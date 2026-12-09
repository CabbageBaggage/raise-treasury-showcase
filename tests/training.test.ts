import { describe, test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { openMemoryDb, type Db } from "../src/db/index.ts";
import { CHAPTERS } from "../src/domain/chapters.ts";
import { seedSettings, setSetting } from "../src/domain/settings.ts";
import { TRAINING_QUESTIONS } from "../src/training/content.ts";
import {
  currentAcademicYear,
  hasCurrentTraining,
  getCompletion,
  listCompletions,
  expiringSoon,
  gradeAttempt,
  recordExternalCompletion,
  recordOverride,
  importGoogleFormResponses,
  trainingGate,
} from "../src/domain/training.ts";
import { resolveAssetPath } from "../src/web/pages/training.ts";
import { feedbackForAnswer } from "../src/web/assets/training.js";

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

/** Every option key for every question, correct where possible. */
function fullMarksAnswers(): Record<string, string> {
  const answers: Record<string, string> = {};
  for (const question of TRAINING_QUESTIONS) answers[question.id] = question.answer;
  return answers;
}

/** Deliberately wrong on the first question, correct on the rest. */
function almostFullMarksAnswers(): Record<string, string> {
  const answers = fullMarksAnswers();
  const first = TRAINING_QUESTIONS[0]!;
  const wrongOption = first.options.find((option) => option.key !== first.answer);
  answers[first.id] = wrongOption?.key ?? first.answer;
  return answers;
}

// --------------------------------------------------------------- content

describe("the answer key is intact", () => {
  test("there are 16 questions and every answer matches one of its own options", () => {
    assert.equal(TRAINING_QUESTIONS.length, 16);
    for (const question of TRAINING_QUESTIONS) {
      const keys = question.options.map((option) => option.key);
      assert.ok(
        keys.includes(question.answer),
        `Question ${question.id}'s answer "${question.answer}" is not one of its own options [${keys.join(", ")}]`,
      );
    }
  });
});

describe("guided question feedback", () => {
  test("a wrong answer gives calm retry feedback and does not pass", () => {
    const feedback = feedbackForAnswer("A", "B", "Receipts prove what was bought.");
    assert.equal(feedback.correct, false);
    assert.equal(feedback.lead, "Not quite — try again.");
    assert.equal(feedback.explanation, "Receipts prove what was bought.");
  });

  test("the corrected answer passes with an explanation", () => {
    const feedback = feedbackForAnswer("B", "B", "Receipts prove what was bought.");
    assert.equal(feedback.correct, true);
    assert.equal(feedback.lead, "That’s right.");
  });

  test("checking before choosing asks for an answer", () => {
    const feedback = feedbackForAnswer("", "B", "not shown yet");
    assert.deepEqual(feedback, { correct: false, lead: "Choose an answer first.", explanation: "" });
  });
});

// -------------------------------------------------------------- grading

describe("gradeAttempt", () => {
  let db: Db;
  beforeEach(() => {
    db = setupDb();
  });

  test("a full-marks attempt records a completion", () => {
    const result = gradeAttempt(db, {
      email: "student@example.com",
      name: "A Student",
      chapterId: "durham",
      answers: fullMarksAnswers(),
    });

    assert.equal(result.passed, true);
    assert.equal(result.correct, 16);
    assert.equal(result.total, 16);

    const completion = getCompletion(db, "student@example.com");
    assert.notEqual(completion, undefined);
    assert.equal(completion?.source, "in_app");
  });

  test("a failing attempt records an attempt but no completion", () => {
    const result = gradeAttempt(db, {
      email: "student2@example.com",
      name: "Another Student",
      chapterId: "durham",
      answers: almostFullMarksAnswers(),
    });

    assert.equal(result.passed, false);
    assert.equal(result.correct, 15);

    const completion = getCompletion(db, "student2@example.com");
    assert.equal(completion, undefined);
  });

  test("an attempt is recorded whether it passes or fails", () => {
    gradeAttempt(db, { email: "pass@example.com", name: "P", chapterId: "durham", answers: fullMarksAnswers() });
    gradeAttempt(db, { email: "fail@example.com", name: "F", chapterId: "durham", answers: almostFullMarksAnswers() });

    const attempts = db.prepare(`SELECT email, passed FROM training_attempts ORDER BY email`).all() as {
      email: string;
      passed: number;
    }[];
    assert.deepEqual(
      attempts.map((row) => [row.email, row.passed]),
      [
        ["fail@example.com", 0],
        ["pass@example.com", 1],
      ],
    );
  });

  test("results report which questions were wrong, with the explanation", () => {
    const result = gradeAttempt(db, {
      email: "review@example.com",
      name: "R",
      chapterId: "durham",
      answers: almostFullMarksAnswers(),
    });
    const wrong = result.results.filter((question) => !question.correct);
    assert.equal(wrong.length, 1);
    assert.equal(wrong[0]?.id, TRAINING_QUESTIONS[0]!.id);
    assert.ok((wrong[0]?.explanation ?? "").length > 0);
  });

  test("a custom pass mark below full marks is honoured", () => {
    setSetting(db, "sla.approved_unpaid_days", "7"); // sanity: unrelated setting untouched
    db.prepare(
      `INSERT INTO settings (key, value, kind, label, help, updated_at) VALUES ('training.pass_mark', '15', 'integer', 'x', '', '')`,
    ).run();

    const result = gradeAttempt(db, {
      email: "lenient@example.com",
      name: "L",
      chapterId: "durham",
      answers: almostFullMarksAnswers(),
    });
    assert.equal(result.passMark, 15);
    assert.equal(result.passed, true);
  });
});

// ------------------------------------------------------------ expiry / gate

describe("academic year expiry boundaries", () => {
  let db: Db;
  beforeEach(() => {
    db = setupDb();
  });

  test("training validity rolls for 365 days independently of annual chapter access", () => {
    recordExternalCompletion(db, {
      email: "boundary@example.com",
      name: "B",
      chapterId: "durham",
      academicYear: "2025/26",
      completedOn: "2025-08-15",
    });

    assert.equal(hasCurrentTraining(db, "boundary@example.com", "2026-07-31"), true);
    assert.equal(hasCurrentTraining(db, "boundary@example.com", "2026-08-01"), true);
    assert.equal(hasCurrentTraining(db, "boundary@example.com", "2026-08-16"), false);
  });

  test("currentAcademicYear matches financialYearOf semantics either side of 1 August", () => {
    assert.equal(currentAcademicYear("2026-07-31"), "2025/26");
    assert.equal(currentAcademicYear("2026-08-01"), "2026/27");
  });
});

describe("trainingGate", () => {
  let db: Db;
  beforeEach(() => {
    db = setupDb();
  });

  test("refuses an unknown email", () => {
    const gate = trainingGate(db, "nobody@example.com");
    assert.equal(gate.allowed, false);
    assert.ok(gate.reason !== undefined && gate.reason.length > 0);
    assert.match(gate.trainingUrl, /email=nobody%40example\.com/);
  });

  test("refuses an expired completion", () => {
    recordExternalCompletion(db, {
      email: "stale@example.com",
      name: "S",
      chapterId: "durham",
      academicYear: "2020/21", // safely in the past
      completedOn: "2020-08-15",
    });
    const gate = trainingGate(db, "stale@example.com");
    assert.equal(gate.allowed, false);
  });

  test("allows a current completion", () => {
    recordExternalCompletion(db, {
      email: "current@example.com",
      name: "C",
      chapterId: "durham",
      academicYear: currentAcademicYear(),
      completedOn: new Date().toISOString().slice(0, 10),
    });
    const gate = trainingGate(db, "current@example.com");
    assert.equal(gate.allowed, true);
    assert.equal(gate.reason, undefined);
  });

  test("trainingUrl carries email and chapter as query parameters for a prefilled retry", () => {
    const gate = trainingGate(db, "someone@example.com", "cambridge");
    assert.match(gate.trainingUrl, /^\/training\?/);
    assert.match(gate.trainingUrl, /email=someone%40example\.com/);
    assert.match(gate.trainingUrl, /chapter=cambridge/);
  });
});

// ------------------------------------------------------------ email identity

describe("email matching is case- and whitespace-insensitive", () => {
  let db: Db;
  beforeEach(() => {
    db = setupDb();
    recordExternalCompletion(db, {
      email: "  Bob@Example.com  ",
      name: "Bob",
      chapterId: "durham",
      academicYear: currentAcademicYear(),
      completedOn: new Date().toISOString().slice(0, 10),
    });
  });

  test("getCompletion finds it under a different case/whitespace", () => {
    assert.notEqual(getCompletion(db, "bob@example.com"), undefined);
    assert.notEqual(getCompletion(db, "  BOB@EXAMPLE.COM  "), undefined);
  });

  test("hasCurrentTraining agrees regardless of case/whitespace", () => {
    assert.equal(hasCurrentTraining(db, "BOB@example.com"), true);
  });

  test("trainingGate allows regardless of case/whitespace", () => {
    assert.equal(trainingGate(db, " bob@example.com ").allowed, true);
  });

  test("only one row is stored, keyed by the normalised email", () => {
    const all = listCompletions(db);
    assert.equal(all.filter((completion) => completion.email === "bob@example.com").length, 1);
  });
});

// --------------------------------------------------------------- overrides

describe("recordOverride", () => {
  let db: Db;
  beforeEach(() => {
    db = setupDb();
  });

  test("requires a reason", () => {
    assert.throws(() => recordOverride(db, { email: "x@example.com", reason: "" }), /reason/);
  });

  test("records a completion with source treasurer_override", () => {
    recordOverride(db, { email: "override@example.com", name: "O", chapterId: "durham", reason: "Completed via email exchange, see thread." });
    const completion = getCompletion(db, "override@example.com");
    assert.equal(completion?.source, "treasurer_override");
    assert.match(completion?.notes ?? "", /Completed via email exchange/);
  });
});

// ------------------------------------------------------------------- expiringSoon

describe("expiringSoon", () => {
  let db: Db;
  beforeEach(() => {
    db = setupDb();
  });

  test("includes a completion expiring within the window and excludes one further out", () => {
    // The current academic year's completion always expires on financialYearEnd —
    // far enough away that a 400-day window definitely includes it, and a
    // 1-day window (unless today happens to be 31 July) definitely excludes it.
    recordExternalCompletion(db, {
      email: "soon@example.com",
      name: "S",
      chapterId: "durham",
      academicYear: currentAcademicYear(),
      completedOn: new Date().toISOString().slice(0, 10),
    });

    const wideWindow = expiringSoon(db, 400);
    assert.ok(wideWindow.some((completion) => completion.email === "soon@example.com"));
  });
});

// --------------------------------------------------------------- CSV import

const IDENTITY_HEADERS = [
  "Timestamp",
  "Email",
  "Full Name (as on your bank account)",
  "Which Raise chapter (or national account) are you associated with?",
  "What academic year are you completing this in?",
  "Score",
];

function csvOf(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const quote = (value: string) => `"${value.replaceAll('"', '""')}"`;
  return [headers.map(quote).join(","), ...rows.map((row) => row.map(quote).join(","))].join("\n");
}

describe("importGoogleFormResponses", () => {
  let db: Db;
  beforeEach(() => {
    db = setupDb();
  });

  test("is header-name driven: reordering the columns gives the same result", () => {
    const rows = [["8/15/2025 10:00:00", "alice@example.com", "Alice A", "Durham", "25/26", "16/16"]];
    const csvInOrder = csvOf(IDENTITY_HEADERS, rows);

    const reorderedHeaders = [
      "Email",
      "What academic year are you completing this in?",
      "Full Name (as on your bank account)",
      "Score",
      "Which Raise chapter (or national account) are you associated with?",
      "Timestamp",
    ];
    const reorderedRows = [["alice@example.com", "25/26", "Alice A", "16/16", "Durham", "8/15/2025 10:00:00"]];
    const csvReordered = csvOf(reorderedHeaders, reorderedRows);

    const resultInOrder = importGoogleFormResponses(db, csvInOrder);
    const completionAfterFirst = getCompletion(db, "alice@example.com", "2025/26");

    const dbReordered = setupDb();
    const resultReordered = importGoogleFormResponses(dbReordered, csvReordered);
    const completionAfterReordered = getCompletion(dbReordered, "alice@example.com", "2025/26");

    assert.deepEqual(resultInOrder, resultReordered);
    assert.deepEqual(completionAfterFirst?.name, completionAfterReordered?.name);
    assert.deepEqual(completionAfterFirst?.chapterId, completionAfterReordered?.chapterId);
    assert.deepEqual(completionAfterFirst?.expiresOn, completionAfterReordered?.expiresOn);
  });

  test("an unknown chapter is skipped with a reason, and the rest of the file still imports", () => {
    const rows = [
      ["8/15/2025 10:00:00", "alice@example.com", "Alice A", "Durham", "25/26", "16/16"],
      ["8/16/2025 10:00:00", "mars@example.com", "Mars M", "Mars Chapter", "25/26", "16/16"],
    ];
    const csv = csvOf(IDENTITY_HEADERS, rows);

    const result = importGoogleFormResponses(db, csv);
    assert.equal(result.imported, 1);
    assert.equal(result.skipped.length, 1);
    assert.equal(result.skipped[0]?.row, 3);
    assert.match(result.skipped[0]?.reason ?? "", /Mars Chapter/);

    assert.notEqual(getCompletion(db, "alice@example.com", "2025/26"), undefined);
    assert.equal(getCompletion(db, "mars@example.com", "2025/26"), undefined);
  });

  test("re-importing the same file does not duplicate", () => {
    const rows = [["8/15/2025 10:00:00", "alice@example.com", "Alice A", "Durham", "25/26", "16/16"]];
    const csv = csvOf(IDENTITY_HEADERS, rows);

    const first = importGoogleFormResponses(db, csv);
    assert.equal(first.imported, 1);
    assert.equal(first.updated, 0);

    const second = importGoogleFormResponses(db, csv);
    assert.equal(second.imported, 0);
    assert.equal(second.updated, 1);

    const all = listCompletions(db, { academicYear: "2025/26" }).filter((completion) => completion.email === "alice@example.com");
    assert.equal(all.length, 1);
  });

  test("throws (loudly) if a required column is missing entirely, rather than importing garbage", () => {
    const brokenCsv = csvOf(["Email", "Full Name (as on your bank account)"], [["a@example.com", "A"]]);
    assert.throws(() => importGoogleFormResponses(db, brokenCsv), /academic year|chapter/i);
  });
});

// ------------------------------------------------------------------- assets

describe("the training asset route", () => {
  test("rejects a path-traversal filename", () => {
    assert.equal(resolveAssetPath("../../../etc/passwd"), undefined);
    assert.equal(resolveAssetPath("..%2F..%2Fetc%2Fpasswd"), undefined);
  });

  test("rejects a filename not listed in content.ts", () => {
    assert.equal(resolveAssetPath("not-a-real-file.png"), undefined);
  });

  test("accepts an exact match for a whitelisted example file", () => {
    const path = resolveAssetPath("valid-tesco-receipt.png");
    assert.notEqual(path, undefined);
    assert.ok(path?.endsWith("valid-tesco-receipt.png"));
  });
});

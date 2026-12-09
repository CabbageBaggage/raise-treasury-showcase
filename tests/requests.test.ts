import { describe, test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { openMemoryDb, nowIso, type Db } from "../src/db/index.ts";
import { CHAPTERS } from "../src/domain/chapters.ts";
import { seedSettings, setSetting } from "../src/domain/settings.ts";
import {
  submitRequest,
  listRequests,
  getRequest,
  listRequestEvents,
  startReview,
  approve,
  directorApprove,
  reject,
  cancel,
  markPaid,
  matchToBank,
  requiresDirectorApproval,
  requestsBreachingSla,
  checkDuplicates,
  officerApprove,
  recordReceiptOverride,
  type ApprovalActor,
} from "../src/domain/requests.ts";
import { resolvePortalToken } from "../src/web/pages/portal.ts";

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

function insertPayee(db: Db, name: string): number {
  const result = db.prepare(`INSERT INTO payees (name, email, created_at) VALUES (?, '', ?)`).run(name, nowIso());
  return Number(result.lastInsertRowid);
}

function insertBankTransaction(db: Db, amountPence: number, txnDate: string): number {
  const importResult = db
    .prepare(`INSERT INTO imports (kind, filename, sha256, imported_at, row_count, notes) VALUES ('coop-bank', 't.csv', 'abc', ?, 1, '')`)
    .run(nowIso());
  const importId = Number(importResult.lastInsertRowid);
  const txnResult = db
    .prepare(
      `INSERT INTO bank_transactions (import_id, txn_date, payment_type, bank_reference, counterparty, amount_pence, dedupe_key, source_line)
       VALUES (?, ?, 'Standing Order', 'REF', 'Test Payee', ?, ?, 1)`,
    )
    .run(importId, txnDate, amountPence, `dedupe-${importId}-${amountPence}-${Math.random()}`);
  return Number(txnResult.lastInsertRowid);
}

function insertOfficer(db: Db, role: "treasurer" | "president", email: string): ApprovalActor {
  const result = db.prepare(
    `INSERT INTO users (email,name,role,active,created_at) VALUES (?,?,?,?,?)`,
  ).run(email, role === "treasurer" ? "Test Treasurer" : "Test President", role, 1, nowIso());
  return { userId: Number(result.lastInsertRowid), role, label: email, authMethod: "google" };
}

// ------------------------------------------------------------- happy path

describe("the happy path end to end", () => {
  let db: Db;
  beforeEach(() => {
    db = setupDb();
  });

  test("submitted -> under_review -> approved -> paid -> bank_matched, with every hop in request_events", () => {
    const submitted = submitRequest(db, {
      chapterId: "durham",
      requesterName: "Committee Member",
      requesterEmail: "member@example.com",
      amountPence: 5_000,
      purpose: "Bake sale supplies",
      submittedAt: "2026-08-01T09:00:00.000Z",
    });

    assert.match(submitted.ref, /^REQ-2026-\d{4}$/);
    assert.equal(submitted.duplicateWarnings.length, 0);

    let request = getRequest(db, submitted.id);
    assert.equal(request?.status, "submitted");

    startReview(db, submitted.id, "Bill (Treasurer)");
    approve(db, submitted.id, "Bill (Treasurer)");
    markPaid(db, submitted.id, "Bill (Treasurer)", "2026-08-10", "FP-0001");

    const bankTxnId = insertBankTransaction(db, -5_000, "2026-08-10");
    matchToBank(db, submitted.id, bankTxnId, "bank-import");

    request = getRequest(db, submitted.id);
    assert.equal(request?.status, "bank_matched");
    assert.equal(request?.bankTransactionId, bankTxnId);

    const events = listRequestEvents(db, submitted.id);
    assert.deepEqual(
      events.map((event) => `${event.fromStatus || "(none)"} -> ${event.toStatus}`),
      [
        "(none) -> submitted",
        "submitted -> under_review",
        "under_review -> approved",
        "approved -> paid",
        "paid -> bank_matched",
      ],
    );
    for (const event of events) {
      assert.ok(event.at.length > 0);
      assert.ok(event.actor.length > 0);
    }

    // The ledger entry is created only at matchToBank, not before.
    const ledgerRows = db.prepare(`SELECT * FROM ledger_entries WHERE bank_transaction_id = ?`).all(bankTxnId) as { amount_pence: number; fund: string; category: string; chapter_id: string }[];
    assert.equal(ledgerRows.length, 1);
    assert.equal(ledgerRows[0]?.amount_pence, -5_000);
    assert.equal(ledgerRows[0]?.fund, "chapter_restricted");
    assert.equal(ledgerRows[0]?.category, "chapter_activity");
    assert.equal(ledgerRows[0]?.chapter_id, "durham");
  });

  test("a National request posts to the unrestricted fund", () => {
    const { id } = submitRequest(db, {
      chapterId: "national",
      requesterName: "Bill",
      amountPence: 2_000,
      purpose: "Stamps",
    });
    startReview(db, id, "someone");
    approve(db, id, "someone");
    markPaid(db, id, "someone", "2026-08-10", "REF1");
    const bankTxnId = insertBankTransaction(db, -2_000, "2026-08-10");
    matchToBank(db, id, bankTxnId);

    const row = db.prepare(`SELECT fund FROM ledger_entries WHERE bank_transaction_id = ?`).get(bankTxnId) as { fund: string };
    assert.equal(row.fund, "unrestricted");
  });
});

describe("production national-officer approval", () => {
  let db: Db;
  let treasurer: ApprovalActor;
  let president: ApprovalActor;

  beforeEach(() => {
    db = setupDb();
    treasurer = insertOfficer(db, "treasurer", "treasurer@example.com");
    president = insertOfficer(db, "president", "president@example.com");
  });

  function underReview(amountPence: number): number {
    const { id } = submitRequest(db, {
      chapterId: "durham",
      requesterName: "Chapter member",
      requesterEmail: "member@example.com",
      amountPence,
      purpose: "Approved chapter activity",
      receiptJudgement: "looks_valid",
    });
    startReview(db, id, treasurer.label);
    return id;
  }

  test("below £200 one current Treasurer or President approval is enough", () => {
    const id = underReview(19_999);
    const approved = officerApprove(db, id, president);
    assert.equal(approved.status, "approved");
    assert.equal(approved.firstApprovalUserId, president.userId);
    assert.equal(approved.secondApprovalUserId, undefined);
  });

  test("at £200 requires two people and both named offices", () => {
    const id = underReview(20_000);
    const first = officerApprove(db, id, treasurer);
    assert.equal(first.status, "under_review");
    assert.equal(first.firstApprovalUserId, treasurer.userId);
    assert.throws(() => officerApprove(db, id, treasurer), /Two distinct/);

    const otherTreasurer = insertOfficer(db, "treasurer", "second-treasurer@example.com");
    assert.throws(() => officerApprove(db, id, otherTreasurer), /one Treasurer approval and one President approval/);

    const approved = officerApprove(db, id, president);
    assert.equal(approved.status, "approved");
    assert.equal(approved.secondApprovalUserId, president.userId);
  });

  test("password recovery cannot approve and a required destination cannot be omitted", () => {
    const id = underReview(10_000);
    assert.throws(
      () => officerApprove(db, id, { ...treasurer, authMethod: "password" }),
      /Google sign-in/,
    );
    db.prepare("UPDATE payment_requests SET payment_destination_required=1 WHERE id=?").run(id);
    assert.throws(() => officerApprove(db, id, treasurer), /payment destination is missing/);
  });

  test("a likely non-receipt needs claimant acknowledgement and a reasoned officer override", () => {
    const { id } = submitRequest(db, {
      chapterId: "durham",
      requesterName: "Chapter member",
      requesterEmail: "member@example.com",
      amountPence: 10_000,
      purpose: "Approved chapter activity",
      receiptJudgement: "likely_not_receipt",
      receiptJudgementReasons: "No merchant or total is visible",
      receiptWarningAcknowledged: true,
      receiptWarningExplanation: "This is the only supplier evidence available.",
    });
    startReview(db, id, treasurer.label);
    assert.throws(() => officerApprove(db, id, treasurer), /reasoned receipt override/);
    assert.throws(() => recordReceiptOverride(db, id, treasurer, "too short"), /at least 10 characters/);
    recordReceiptOverride(db, id, treasurer, "Supplier confirmation checked against the bank record.");
    assert.equal(officerApprove(db, id, treasurer).status, "approved");
  });
});

describe("receipt link safety", () => {
  test("accepts an HTTPS receipt link", () => {
    const db = setupDb();
    const result = submitRequest(db, {
      chapterId: "durham",
      requesterName: "Alice",
      amountPence: 1_000,
      purpose: "Supplies",
      receiptUrl: "https://drive.google.com/example",
    });
    assert.equal(getRequest(db, result.id)?.receiptUrl, "https://drive.google.com/example");
  });

  test("rejects an active-content receipt link before writing anything", () => {
    const db = setupDb();
    assert.throws(
      () =>
        submitRequest(db, {
          chapterId: "durham",
          requesterName: "Alice",
          amountPence: 1_000,
          purpose: "Supplies",
          receiptUrl: "javascript:alert(document.cookie)",
        }),
      /must use HTTPS/,
    );
    assert.equal(listRequests(db).length, 0);
  });
});

// ----------------------------------------------------------- illegal moves

describe("every illegal transition throws, naming the current status", () => {
  let db: Db;
  let id: number;
  beforeEach(() => {
    db = setupDb();
    id = submitRequest(db, { chapterId: "durham", requesterName: "Alice", amountPence: 1_000, purpose: "Snacks" }).id;
  });

  test("approve() before startReview() throws", () => {
    assert.throws(() => approve(db, id, "treasurer"), /'submitted'/);
  });

  test("markPaid() before approve() throws", () => {
    assert.throws(() => markPaid(db, id, "treasurer", "2026-08-10", "REF"), /'submitted'/);
  });

  test("matchToBank() before markPaid() throws", () => {
    assert.throws(() => matchToBank(db, id, 999), /'submitted'/);
  });

  test("startReview() twice throws the second time", () => {
    startReview(db, id, "treasurer");
    assert.throws(() => startReview(db, id, "treasurer"), /'under_review'/);
  });

  test("reject() after paid throws", () => {
    startReview(db, id, "treasurer");
    approve(db, id, "treasurer");
    markPaid(db, id, "treasurer", "2026-08-10", "REF");
    assert.throws(() => reject(db, id, "treasurer", "too late"), /'paid'/);
  });

  test("cancel() after bank_matched throws", () => {
    startReview(db, id, "treasurer");
    approve(db, id, "treasurer");
    markPaid(db, id, "treasurer", "2026-08-10", "REF");
    const bankTxnId = insertBankTransaction(db, -1_000, "2026-08-10");
    matchToBank(db, id, bankTxnId);
    assert.throws(() => cancel(db, id, "treasurer"), /'bank_matched'/);
  });

  test("directorApprove() after approved throws", () => {
    startReview(db, id, "treasurer");
    approve(db, id, "treasurer");
    assert.throws(() => directorApprove(db, id, "director"), /'approved'/);
  });

  test("an illegal transition never mutates state (no silent no-op)", () => {
    const before = getRequest(db, id);
    try {
      approve(db, id, "treasurer");
    } catch {
      // expected
    }
    const after = getRequest(db, id);
    assert.deepEqual(before, after);
    assert.equal(listRequestEvents(db, id).length, 1); // only the submission event
  });

  test("a nonexistent request id throws", () => {
    assert.throws(() => startReview(db, 999_999, "treasurer"), /No such payment request/);
  });
});

// -------------------------------------------------------- director threshold

describe("Director co-approval threshold", () => {
  let db: Db;
  beforeEach(() => {
    db = setupDb();
  });

  test("requiresDirectorApproval reads the setting rather than a hard-coded number", () => {
    assert.equal(requiresDirectorApproval(db, 19_999), false);
    assert.equal(requiresDirectorApproval(db, 20_000), true); // seeded threshold is £200 = 20000p
    setSetting(db, "approval.director_threshold_pence", "5000");
    assert.equal(requiresDirectorApproval(db, 5_000), true);
    assert.equal(requiresDirectorApproval(db, 4_999), false);
  });

  test("a request over the threshold cannot be approved without director approval", () => {
    const { id } = submitRequest(db, {
      chapterId: "durham",
      requesterName: "Alice",
      amountPence: 25_000, // over the £200 threshold
      purpose: "New banner",
    });
    startReview(db, id, "treasurer");

    assert.throws(() => approve(db, id, "treasurer"), /Director/);
    assert.equal(getRequest(db, id)?.status, "under_review");

    directorApprove(db, id, "Alex (Director)");
    const approved = approve(db, id, "treasurer");
    assert.equal(approved.status, "approved");
  });

  test("one Director cannot supply both required signatures while covering Treasurer operations", () => {
    const { id } = submitRequest(db, {
      chapterId: "durham",
      requesterName: "Alice",
      amountPence: 25_000,
      purpose: "New banner",
    });
    const director = "Alex Morgan <director@example.org>";
    startReview(db, id, director);
    directorApprove(db, id, director);
    assert.throws(() => approve(db, id, director), /two distinct signed-in people/);
    assert.equal(getRequest(db, id)?.status, "under_review");
  });

  test("a request under the threshold can be approved directly", () => {
    const { id } = submitRequest(db, {
      chapterId: "durham",
      requesterName: "Alice",
      amountPence: 1_000,
      purpose: "Snacks",
    });
    startReview(db, id, "treasurer");
    const approved = approve(db, id, "treasurer");
    assert.equal(approved.status, "approved");
  });
});

// ------------------------------------------------------------ self-approval

describe("self-approval blocking", () => {
  let db: Db;
  beforeEach(() => {
    db = setupDb();
  });

  test("is refused when the setting is on and the actor is the requester", () => {
    const { id } = submitRequest(db, {
      chapterId: "durham",
      requesterName: "Sam Patel",
      requesterEmail: "bill@example.com",
      amountPence: 1_000,
      purpose: "Snacks",
    });
    startReview(db, id, "bill@example.com");
    assert.throws(() => approve(db, id, "bill@example.com"), /self-approval/);
    assert.equal(getRequest(db, id)?.status, "under_review");
  });

  test("matching by name (case/whitespace-insensitive) is also blocked", () => {
    const { id } = submitRequest(db, {
      chapterId: "durham",
      requesterName: "Sam Patel",
      amountPence: 1_000,
      purpose: "Snacks",
    });
    startReview(db, id, "  SAM PATEL  ");
    assert.throws(() => approve(db, id, "  SAM PATEL  "), /self-approval/);
  });

  test("a signed-session audit label cannot bypass the self-approval block", () => {
    const db = setupDb();
    const { id } = submitRequest(db, {
      chapterId: "durham",
      requesterName: "Alice Example",
      requesterEmail: "alice@example.org",
      amountPence: 1_000,
      purpose: "Supplies",
    });
    startReview(db, id, "Treasurer");
    assert.throws(() => approve(db, id, "Alice Example <alice@example.org>"), /self-approval/);
  });

  test("a different actor can approve the same request", () => {
    const { id } = submitRequest(db, {
      chapterId: "durham",
      requesterName: "Sam Patel",
      requesterEmail: "bill@example.com",
      amountPence: 1_000,
      purpose: "Snacks",
    });
    startReview(db, id, "bill@example.com");
    const approved = approve(db, id, "alex.morgan@example.com");
    assert.equal(approved.status, "approved");
  });

  test("turning the setting off allows self-approval", () => {
    setSetting(db, "approval.self_approval_blocked", "false");
    const { id } = submitRequest(db, {
      chapterId: "durham",
      requesterName: "Sam Patel",
      requesterEmail: "bill@example.com",
      amountPence: 1_000,
      purpose: "Snacks",
    });
    startReview(db, id, "bill@example.com");
    const approved = approve(db, id, "bill@example.com");
    assert.equal(approved.status, "approved");
  });
});

// -------------------------------------------------------------- duplicates

describe("the duplicate guard", () => {
  let db: Db;
  let payeeId: number;
  beforeEach(() => {
    db = setupDb();
    payeeId = insertPayee(db, "Fictional Payee A");
  });

  test("catches same payee + same amount inside the 60-day window", () => {
    submitRequest(db, {
      chapterId: "cambridge",
      requesterName: "A",
      payeeId,
      amountPence: 6_840,
      purpose: "Reimbursement",
      submittedAt: "2025-10-20T00:00:00.000Z",
    });

    const second = submitRequest(db, {
      chapterId: "cambridge",
      requesterName: "B",
      payeeId,
      amountPence: 6_840,
      purpose: "Reimbursement (again?)",
      submittedAt: "2025-12-05T00:00:00.000Z", // 46 days later — the gap between the sample books' flagged pair
    });

    assert.equal(second.duplicateWarnings.length, 1);
    assert.match(second.duplicateWarnings[0]?.reason ?? "", /£68\.40/);
  });

  test("ignores the same payee + amount outside the window", () => {
    submitRequest(db, {
      chapterId: "cambridge",
      requesterName: "A",
      payeeId,
      amountPence: 1_200,
      purpose: "Reimbursement",
      submittedAt: "2025-10-01T00:00:00.000Z",
    });

    const second = submitRequest(db, {
      chapterId: "cambridge",
      requesterName: "B",
      payeeId,
      amountPence: 1_200,
      purpose: "Unrelated, much later",
      submittedAt: "2026-06-01T00:00:00.000Z", // well over 60 days later
    });

    assert.equal(second.duplicateWarnings.length, 0);
  });

  test("does not flag different amounts for the same payee", () => {
    submitRequest(db, { chapterId: "cambridge", requesterName: "A", payeeId, amountPence: 500, purpose: "X" });
    const second = submitRequest(db, { chapterId: "cambridge", requesterName: "B", payeeId, amountPence: 999, purpose: "Y" });
    assert.equal(second.duplicateWarnings.length, 0);
  });

  test("an identical receipt hash is flagged regardless of payee/amount", () => {
    const otherPayee = insertPayee(db, "Someone Else");
    submitRequest(db, {
      chapterId: "durham",
      requesterName: "A",
      payeeId,
      amountPence: 500,
      purpose: "X",
      receiptSha256: "deadbeef",
    });
    const second = submitRequest(db, {
      chapterId: "edinburgh",
      requesterName: "B",
      payeeId: otherPayee,
      amountPence: 999,
      purpose: "Y",
      receiptSha256: "deadbeef",
    });
    assert.equal(second.duplicateWarnings.length, 1);
    assert.match(second.duplicateWarnings[0]?.reason ?? "", /receipt/);
  });

  test("rejected/cancelled requests are not counted as duplicates", () => {
    const first = submitRequest(db, {
      chapterId: "cambridge",
      requesterName: "A",
      payeeId,
      amountPence: 1_325,
      purpose: "X",
      submittedAt: "2026-04-02T00:00:00.000Z",
    });
    startReview(db, first.id, "treasurer");
    reject(db, first.id, "treasurer", "duplicate of something else");

    const second = submitRequest(db, {
      chapterId: "cambridge",
      requesterName: "B",
      payeeId,
      amountPence: 1_325,
      purpose: "Y",
      submittedAt: "2026-05-19T00:00:00.000Z",
    });
    assert.equal(second.duplicateWarnings.length, 0);
  });

  test("checkDuplicates does not flag a request against itself", () => {
    const { id } = submitRequest(db, {
      chapterId: "cambridge",
      requesterName: "A",
      payeeId,
      amountPence: 1_000,
      purpose: "X",
      submittedAt: "2026-04-02T00:00:00.000Z",
    });
    const request = getRequest(db, id);
    const warnings = checkDuplicates(db, {
      payeeId,
      amountPence: request?.amountPence ?? 0,
      submittedAt: request?.submittedAt ?? "",
      receiptSha256: undefined,
      excludeRequestId: id,
    });
    assert.equal(warnings.length, 0);
  });
});

// -------------------------------------------------------------------- SLA

describe("requestsBreachingSla", () => {
  let db: Db;
  beforeEach(() => {
    db = setupDb();
  });

  test("flags an approved-but-unpaid request older than the SLA", () => {
    const { id } = submitRequest(db, {
      chapterId: "durham",
      requesterName: "Alice",
      amountPence: 1_000,
      purpose: "Snacks",
      submittedAt: "2026-01-01T00:00:00.000Z",
    });
    startReview(db, id, "treasurer");
    approve(db, id, "treasurer");
    // Backdate approved_at well past the 7-day SLA.
    db.prepare(`UPDATE payment_requests SET approved_at = '2026-01-01T00:00:00.000Z' WHERE id = ?`).run(id);

    const breaches = requestsBreachingSla(db);
    assert.ok(breaches.some((breach) => breach.id === id));
  });

  test("does not flag a request approved within the SLA window", () => {
    const { id } = submitRequest(db, { chapterId: "durham", requesterName: "Alice", amountPence: 1_000, purpose: "Snacks" });
    startReview(db, id, "treasurer");
    approve(db, id, "treasurer"); // approved_at = now
    const breaches = requestsBreachingSla(db);
    assert.equal(breaches.some((breach) => breach.id === id), false);
  });

  test("does not flag a paid request", () => {
    const { id } = submitRequest(db, {
      chapterId: "durham",
      requesterName: "Alice",
      amountPence: 1_000,
      purpose: "Snacks",
      submittedAt: "2026-01-01T00:00:00.000Z",
    });
    startReview(db, id, "treasurer");
    approve(db, id, "treasurer");
    db.prepare(`UPDATE payment_requests SET approved_at = '2026-01-01T00:00:00.000Z' WHERE id = ?`).run(id);
    markPaid(db, id, "treasurer", "2026-08-10", "REF");

    const breaches = requestsBreachingSla(db);
    assert.equal(breaches.some((breach) => breach.id === id), false);
  });
});

// ---------------------------------------------------------------- listing

describe("listRequests / getRequest", () => {
  let db: Db;
  beforeEach(() => {
    db = setupDb();
  });

  test("filters by status and chapter", () => {
    const a = submitRequest(db, { chapterId: "durham", requesterName: "A", amountPence: 100, purpose: "x" }).id;
    submitRequest(db, { chapterId: "cambridge", requesterName: "B", amountPence: 200, purpose: "y" });
    startReview(db, a, "treasurer");

    assert.equal(listRequests(db, { chapterId: "durham" }).length, 1);
    assert.equal(listRequests(db, { status: "under_review" }).length, 1);
    assert.equal(listRequests(db, { status: "submitted" }).length, 1);
    assert.equal(listRequests(db).length, 2);
  });

  test("getRequest returns undefined for a missing id", () => {
    assert.equal(getRequest(db, 12345), undefined);
  });

  test("refs are unique and sequential within a year", () => {
    const refs = Array.from({ length: 3 }, (_unused, index) =>
      submitRequest(db, {
        chapterId: "durham",
        requesterName: `R${index}`,
        amountPence: 100,
        purpose: "x",
        submittedAt: "2026-01-01T00:00:00.000Z",
      }).ref,
    );
    assert.deepEqual(refs, ["REQ-2026-0001", "REQ-2026-0002", "REQ-2026-0003"]);
  });
});

// ---------------------------------------------------------- portal tokens

describe("chapter portal token resolution", () => {
  let db: Db;
  beforeEach(() => {
    db = setupDb();
  });

  function insertToken(token: string, opts: { expiresAt: string; revoked?: boolean }): void {
    db.prepare(`INSERT INTO chapter_tokens (token, chapter_id, issued_at, expires_at, revoked) VALUES (?, 'durham', ?, ?, ?)`).run(
      token,
      nowIso(),
      opts.expiresAt,
      opts.revoked === true ? 1 : 0,
    );
  }

  test("an unknown token is rejected", () => {
    const result = resolvePortalToken(db, "no-such-token");
    assert.equal(result.ok, false);
  });

  test("a revoked token is rejected", () => {
    insertToken("revoked-token", { expiresAt: "2099-01-01", revoked: true });
    const result = resolvePortalToken(db, "revoked-token");
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.reason, /revoked/);
  });

  test("an expired token is rejected", () => {
    insertToken("expired-token", { expiresAt: "2020-01-01" });
    const result = resolvePortalToken(db, "expired-token");
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.reason, /expired/);
  });

  test("a valid, unexpired, unrevoked token resolves to its chapter", () => {
    insertToken("good-token", { expiresAt: "2099-01-01" });
    const result = resolvePortalToken(db, "good-token");
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.chapterId, "durham");
  });
});

import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { openMemoryDb, nowIso, transact, type Db } from "../src/db/index.ts";
import { CHAPTERS } from "../src/domain/chapters.ts";
import type { PaymentRequest, SlaBreach } from "../src/domain/requests.ts";
import {
  queueNotification,
  pendingNotifications,
  markSent,
  markFailed,
  dispatchPending,
  MAX_NOTIFICATION_DELIVERY_ATTEMPTS,
  nextNotificationAttemptAt,
  retryNotification,
  submissionConfirmation,
  nationalApprovalRequest,
  approvalOutcome,
  paymentMade,
  slaBreachDigest,
  type Notification,
} from "../src/domain/notifications.ts";
import { resendConfigured } from "../src/ops/resend.ts";

// -------------------------------------------------------------- fixtures

function fixtureRequest(overrides: Partial<PaymentRequest> = {}): PaymentRequest {
  return {
    id: 1,
    ref: "REQ-2026-0007",
    chapterId: "durham",
    submittedAt: "2026-08-01T09:00:00.000Z",
    requesterName: "Alice Requester",
    requesterEmail: "alice@example.com",
    payeeId: undefined,
    paymentDestinationVersionId: undefined,
    paymentDestinationRequired: false,
    amountPence: 500_00, // £500.00
    purpose: "Bake sale supplies",
    receiptUrl: "",
    receiptSha256: "",
    receiptId: undefined,
    receiptJudgement: "manual_review",
    receiptJudgementReasons: "",
    receiptWarningAcknowledgedAt: undefined,
    receiptWarningExplanation: "",
    receiptOverrideBy: "",
    receiptOverrideAt: undefined,
    receiptOverrideReason: "",
    budgetLineId: undefined,
    status: "submitted",
    approvedBy: "",
    approvedAt: undefined,
    directorApprovedBy: "",
    directorApprovedAt: undefined,
    firstApprovalUserId: undefined,
    secondApprovalUserId: undefined,
    rejectedReason: "",
    paidOn: undefined,
    paidReference: "",
    bankTransactionId: undefined,
    notes: "",
    ...overrides,
  };
}

function fixtureBreach(overrides: Partial<SlaBreach> = {}): SlaBreach {
  return { ...fixtureRequest(), status: "approved", daysApproved: 14, ...overrides };
}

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
  return db;
}

/** notifications.request_id has an FK to payment_requests(id); insert a minimal row to satisfy it. */
function insertPaymentRequest(db: Db, id: number): void {
  db.prepare(
    `INSERT INTO payment_requests
       (id, ref, chapter_id, submitted_at, requester_name, requester_email, payee_id, amount_pence, purpose,
        receipt_url, receipt_sha256, status, approved_by, approved_at, director_approved_by,
        director_approved_at, rejected_reason, paid_on, paid_reference, bank_transaction_id, notes)
     VALUES (?, ?, 'durham', ?, 'Test Requester', '', NULL, 100, 'Test', '', '', 'submitted', '', NULL, '', NULL, '', NULL, '', NULL, '')`,
  ).run(id, `REQ-TEST-${id}`, nowIso());
}

// --------------------------------------------------------------- composers

describe("notification composers", () => {
  test("submissionConfirmation quotes the ref and the amount in pounds", () => {
    const { subject, body } = submissionConfirmation(fixtureRequest());
    assert.match(subject, /REQ-2026-0007/);
    assert.match(subject, /£500\.00/);
    assert.match(body, /REQ-2026-0007/);
    assert.match(body, /£500\.00/);
  });

  test("nationalApprovalRequest includes amount, chapter, purpose, and the request URL", () => {
    const { subject, body } = nationalApprovalRequest(fixtureRequest({ chapterId: "cambridge" }), {
      requestUrl: "https://treasury.example.org/requests/1",
    });
    assert.match(subject, /£500\.00/);
    assert.match(body, /£500\.00/);
    assert.match(body, /Cambridge/);
    assert.match(body, /Bake sale supplies/);
    assert.match(body, /https:\/\/treasury\.example\.org\/requests\/1/);
  });

  test("approvalOutcome (approved) contains the ref and amount", () => {
    const { subject, body } = approvalOutcome(fixtureRequest({ status: "approved" }), "approved");
    assert.match(subject, /REQ-2026-0007/);
    assert.match(body, /£500\.00/);
    assert.doesNotMatch(subject.toLowerCase(), /reject/);
  });

  test("approvalOutcome (rejected) MUST carry the reason", () => {
    const request = fixtureRequest({ status: "rejected", rejectedReason: "No receipt was attached." });
    const { subject, body } = approvalOutcome(request, "rejected");
    assert.match(subject, /REQ-2026-0007/);
    assert.match(body, /£500\.00/);
    assert.match(body, /No receipt was attached\./);
  });

  test("paymentMade contains the ref and amount", () => {
    const { subject, body } = paymentMade(
      fixtureRequest({ status: "paid", paidOn: "2026-08-10", paidReference: "FP-0099" }),
    );
    assert.match(subject, /REQ-2026-0007/);
    assert.match(body, /£500\.00/);
    assert.match(body, /FP-0099/);
  });

  test("slaBreachDigest lists every breach with ref, amount and chapter", () => {
    const breaches = [
      fixtureBreach({ id: 1, ref: "REQ-2026-0001", chapterId: "durham", amountPence: 1_000, daysApproved: 10 }),
      fixtureBreach({ id: 2, ref: "REQ-2026-0002", chapterId: "cambridge", amountPence: 2_500, daysApproved: 20 }),
    ];
    const { subject, body } = slaBreachDigest(breaches, 7);
    assert.match(subject, /2/);
    assert.match(body, /REQ-2026-0001/);
    assert.match(body, /£10\.00/);
    assert.match(body, /Durham/);
    assert.match(body, /REQ-2026-0002/);
    assert.match(body, /£25\.00/);
    assert.match(body, /Cambridge/);
  });

  test("slaBreachDigest with no breaches says so plainly", () => {
    const { body } = slaBreachDigest([], 7);
    assert.match(body, /within the 7-day/);
  });
});

// ----------------------------------------------------------------- outbox

describe("the notification outbox", () => {
  let db: Db;
  beforeEach(() => {
    db = setupDb();
  });

  test("queueNotification inserts a row that pendingNotifications finds", () => {
    insertPaymentRequest(db, 42);
    const id = queueNotification(db, {
      kind: "submission_confirmation",
      toEmail: "alice@example.com",
      subject: "Test subject",
      body: "Test body",
      requestId: 42,
    });
    assert.ok(id > 0);

    const pending = pendingNotifications(db);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.id, id);
    assert.equal(pending[0]?.toEmail, "alice@example.com");
    assert.equal(pending[0]?.requestId, 42);
    assert.equal(pending[0]?.sentAt, undefined);
    assert.equal(pending[0]?.attempts, 0);
  });

  test("queueNotification inside a rolled-back transaction leaves no row (atomicity)", () => {
    assert.throws(() => {
      transact(db, () => {
        queueNotification(db, { kind: "submission_confirmation", toEmail: "x@example.com", subject: "s", body: "b" });
        throw new Error("simulated failure after queueing");
      });
    }, /simulated failure/);

    assert.equal(pendingNotifications(db).length, 0);
  });

  test("markSent removes a notification from the pending list", () => {
    const id = queueNotification(db, { kind: "payment_made", toEmail: "a@example.com", subject: "s", body: "b" });
    markSent(db, id);
    assert.equal(pendingNotifications(db).length, 0);
  });

  test("markFailed increments attempts and records the error, but leaves the row pending", () => {
    const id = queueNotification(db, { kind: "payment_made", toEmail: "a@example.com", subject: "s", body: "b" });
    markFailed(db, id, "boom");
    markFailed(db, id, "boom again");

    const pending = pendingNotifications(db);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.attempts, 2);
    assert.equal(pending[0]?.lastError, "boom again");
  });

  test("pendingNotifications respects its limit", () => {
    for (let i = 0; i < 5; i += 1) {
      queueNotification(db, { kind: "payment_made", toEmail: `a${i}@example.com`, subject: "s", body: "b" });
    }
    assert.equal(pendingNotifications(db, 2).length, 2);
  });
});

// ------------------------------------------------------------- dispatching

describe("dispatchPending", () => {
  let db: Db;
  beforeEach(() => {
    db = setupDb();
  });

  test("a successful send marks the row sent and is not retried", async () => {
    const id = queueNotification(db, { kind: "payment_made", toEmail: "a@example.com", subject: "s", body: "b" });

    const sentTo: string[] = [];
    const summary = await dispatchPending(db, async (notification: Notification) => {
      sentTo.push(notification.toEmail);
    });

    assert.deepEqual(sentTo, ["a@example.com"]);
    assert.equal(summary.sent, 1);
    assert.equal(summary.failed, 0);
    assert.equal(pendingNotifications(db).length, 0);

    // Calling again finds nothing left to send.
    const second = await dispatchPending(db, async () => {
      throw new Error("should not be called — nothing is pending");
    });
    assert.equal(second.sent, 0);
    void id;
  });

  test("a throwing send records the error, increments attempts, and does not throw out of dispatchPending", async () => {
    queueNotification(db, { kind: "payment_made", toEmail: "a@example.com", subject: "s", body: "b" });

    const summary = await dispatchPending(db, async () => {
      throw new Error("SMTP server unreachable");
    });

    assert.equal(summary.sent, 0);
    assert.equal(summary.failed, 1);

    const pending = pendingNotifications(db);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.attempts, 1);
    assert.equal(pending[0]?.lastError, "SMTP server unreachable");
  });

  test("an empty-message AggregateError records its nested network cause", async () => {
    queueNotification(db, { kind: "chapter_invitation", toEmail: "leader@example.com", subject: "s", body: "b" });
    const networkError = Object.assign(new Error("connect ENETUNREACH 2607:f8b0::1:587"), {
      code: "ENETUNREACH",
    });

    const summary = await dispatchPending(db, async () => {
      throw new AggregateError([networkError]);
    });

    assert.equal(summary.failed, 1);
    const [pending] = pendingNotifications(db);
    assert.ok(pending);
    assert.equal(pending.attempts, 1);
    assert.match(pending.lastError, /AggregateError/);
    assert.match(pending.lastError, /ENETUNREACH/);
  });

  test("an Error with no message still records a diagnostic", async () => {
    queueNotification(db, { kind: "chapter_invitation", toEmail: "leader@example.com", subject: "s", body: "b" });

    await dispatchPending(db, async () => {
      throw new Error("");
    });

    assert.equal(pendingNotifications(db)[0]?.lastError, "Error");
  });

  test("failed delivery backs off exponentially, pauses, and can be explicitly re-queued", async () => {
    const id = queueNotification(db, {
      kind: "chapter_invitation",
      toEmail: "leader@example.com",
      subject: "s",
      body: "b",
    });
    db.prepare("UPDATE notifications SET created_at = ? WHERE id = ?").run("2026-08-14T10:00:00.000Z", id);
    const fail = async (): Promise<void> => {
      throw new Error("blocked");
    };

    assert.equal((await dispatchPending(db, fail, 50, "2026-08-14T10:00:00.000Z")).failed, 1);
    assert.equal((await dispatchPending(db, fail, 50, "2026-08-14T10:00:30.000Z")).skipped, 1);
    assert.equal((await dispatchPending(db, fail, 50, "2026-08-14T10:01:00.000Z")).failed, 1);
    assert.equal((await dispatchPending(db, fail, 50, "2026-08-14T10:02:00.000Z")).skipped, 1);
    assert.equal((await dispatchPending(db, fail, 50, "2026-08-14T10:03:00.000Z")).failed, 1);
    assert.equal((await dispatchPending(db, fail, 50, "2026-08-14T10:07:00.000Z")).failed, 1);
    assert.equal((await dispatchPending(db, fail, 50, "2026-08-14T10:15:00.000Z")).failed, 1);

    const [paused] = pendingNotifications(db);
    assert.ok(paused);
    assert.equal(paused.attempts, MAX_NOTIFICATION_DELIVERY_ATTEMPTS);
    assert.equal(nextNotificationAttemptAt(paused), undefined);
    assert.deepEqual(await dispatchPending(db, fail, 50, "2026-08-15T10:00:00.000Z"), {
      sent: 0,
      failed: 0,
      skipped: 1,
    });

    assert.equal(retryNotification(db, id), true);
    assert.equal(retryNotification(db, id), false, "only a paused notification can be reset");
    const [requeued] = pendingNotifications(db);
    assert.ok(requeued);
    assert.equal(requeued.attempts, 0);
    assert.equal(requeued.lastError, "");
    assert.equal(nextNotificationAttemptAt(requeued), "2026-08-14T10:00:00.000Z");
  });

  test("mixed success and failure: each row is handled independently", async () => {
    queueNotification(db, { kind: "payment_made", toEmail: "good@example.com", subject: "s", body: "b" });
    queueNotification(db, { kind: "payment_made", toEmail: "bad@example.com", subject: "s", body: "b" });

    const summary = await dispatchPending(db, async (notification: Notification) => {
      if (notification.toEmail === "bad@example.com") throw new Error("rejected");
    });

    assert.equal(summary.sent, 1);
    assert.equal(summary.failed, 1);
    const pending = pendingNotifications(db);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.toEmail, "bad@example.com");
  });

  describe("with Resend delivery disabled and no send function supplied", () => {
    const resendVars = ["RAISE_RESEND_API_KEY", "RAISE_EMAIL_DELIVERY_ENABLED"] as const;
    let saved: Record<string, string | undefined>;

    beforeEach(() => {
      saved = {};
      for (const key of resendVars) {
        saved[key] = process.env[key];
        delete process.env[key];
      }
    });

    afterEach(() => {
      for (const key of resendVars) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    });

    test("resendConfigured() is false", () => {
      assert.equal(resendConfigured(), false);
    });

    test("dispatchPending logs and leaves every row exactly as queued, rather than crashing", async () => {
      const id = queueNotification(db, { kind: "payment_made", toEmail: "a@example.com", subject: "s", body: "b" });

      const summary = await dispatchPending(db);

      assert.equal(summary.sent, 0);
      assert.equal(summary.failed, 0);
      assert.equal(summary.skipped, 1);

      const pending = pendingNotifications(db);
      assert.equal(pending.length, 1);
      assert.equal(pending[0]?.id, id);
      assert.equal(pending[0]?.attempts, 0);
      assert.equal(pending[0]?.sentAt, undefined);
    });
  });
});

test('immediate invitation dispatch sends only the requested invite and does not race the scheduler', async () => {
  const db = openMemoryDb();
  const first = queueNotification(db, {kind: 'chapter_invitation', toEmail: 'first@example.org', subject: 'First', body: 'First'});
  const second = queueNotification(db, {kind: 'chapter_invitation', toEmail: 'second@example.org', subject: 'Second', body: 'Second'});
  // A real invitation FK is needed to scope delivery; use a harmless synthetic chapter.
  db.prepare("INSERT INTO chapters(id,name,aliases,status,is_national,notes) VALUES('test','Test','','active',0,'')").run();
  db.prepare("INSERT INTO chapter_invitations(token,email,chapter_id,invited_by,created_at,expires_at) VALUES('test-token','second@example.org','test','test','2026-09-30','2027-01-01')").run();
  db.prepare('UPDATE notifications SET invitation_id=1 WHERE id=?').run(second);
  let finish!: () => void; const hold = new Promise<void>(resolve => { finish = resolve; });
  let calls = 0;
  const immediate = dispatchPending(db, async n => { assert.equal(n.id, second); calls++; await hold; }, 1, new Date().toISOString(), 1);
  await dispatchPending(db, async n => { assert.equal(n.id, first); }, 50);
  finish(); await immediate; assert.equal(calls, 1);
  db.close();
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openMemoryDb } from "../src/db/index.ts";
import {
  acceptInvitation,
  activateMembershipFromTraining,
  createInvitation,
  listPendingInvitations,
  membershipForUser,
  membershipState,
  nextChapterAccessCutoff,
  queueChapterAccessReminders,
  revokeExpiredChapterMemberships,
  revokeInvitation,
} from "../src/domain/chapter-memberships.ts";
import { pendingNotifications } from "../src/domain/notifications.ts";

function chapter(db: ReturnType<typeof openMemoryDb>): void {
  db.prepare(
    "INSERT INTO chapters (id, name, aliases, status, is_national, notes) VALUES ('durham', 'Durham', '', 'active', 0, '')",
  ).run();
}

function completion(db: ReturnType<typeof openMemoryDb>, email: string): number {
  const result = db.prepare(
    `INSERT INTO training_completions
       (email, name, chapter_id, academic_year, completed_on, expires_on, source, score, notes, recorded_at)
     VALUES (?, 'Leader', 'durham', '2026/27', '2026-08-12', '2027-08-12', 'in_app', '16/16', '', '2026-08-12T10:00:00.000Z')`,
  ).run(email);
  return Number(result.lastInsertRowid);
}

describe("chapter membership invitations and annual revocation", () => {
  it("lists only live, unused invitations for the requested chapter", () => {
    const db = openMemoryDb();
    chapter(db);
    db.prepare(
      "INSERT INTO chapters (id, name, aliases, status, is_national, notes) VALUES ('ucl', 'UCL', '', 'active', 0, '')",
    ).run();

    const first = createInvitation(db, { email: "leader@example.org", chapterId: "durham", invitedBy: "Treasurer" });
    const replacement = createInvitation(db, { email: "leader@example.org", chapterId: "durham", invitedBy: "Treasurer" });
    const otherChapter = createInvitation(db, { email: "ucl@example.org", chapterId: "ucl", invitedBy: "Treasurer" });

    assert.deepEqual(listPendingInvitations(db, { chapterId: "durham" }).map((item) => item.id), [replacement.id]);
    assert.equal(listPendingInvitations(db, { chapterId: "durham" })[0]?.token, replacement.token);
    assert.ok(!listPendingInvitations(db).some((item) => item.token === first.token), "a reissued link must hide the revoked token");
    assert.ok(listPendingInvitations(db).some((item) => item.token === otherChapter.token));

    db.prepare("UPDATE chapter_invitations SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(replacement.id);
    assert.deepEqual(listPendingInvitations(db, { chapterId: "durham" }), []);
    db.close();
  });

  it("cancels a mistyped invitation without touching the correct one", () => {
    const db = openMemoryDb();
    chapter(db);
    db.prepare(
      "INSERT INTO chapters (id, name, aliases, status, is_national, notes) VALUES ('ucl', 'UCL', '', 'active', 0, '')",
    ).run();
    const typo = createInvitation(db, { email: "wrogn@example.org", chapterId: "durham", invitedBy: "Treasurer" });
    const correct = createInvitation(db, { email: "right@example.org", chapterId: "durham", invitedBy: "Treasurer" });

    assert.equal(revokeInvitation(db, typo.id, "durham"), true);
    assert.deepEqual(listPendingInvitations(db, { chapterId: "durham" }).map((i) => i.id), [correct.id]);

    // The revoked link is dead, and the correct one still works.
    assert.equal(
      acceptInvitation(db, typo.token, { email: "wrogn@example.org", name: "Typo", googleSub: "typo-sub" }),
      undefined,
    );
    assert.equal(
      acceptInvitation(db, correct.token, { email: "right@example.org", name: "Right", googleSub: "right-sub" })?.chapterId,
      "durham",
    );

    assert.equal(revokeInvitation(db, typo.id, "durham"), false, "cancelling twice is not a second success");
    assert.equal(revokeInvitation(db, correct.id, "durham"), false, "an accepted invitation is not cancellable");
    assert.equal(revokeInvitation(db, 999_999, "durham"), false, "an unknown invitation is not cancellable");
    db.close();
  });

  it("never delivers an invitation after it is replaced, revoked, accepted or expired", () => {
    const db = openMemoryDb();
    chapter(db);
    const first = createInvitation(db, { email: "leader@example.org", chapterId: "durham", invitedBy: "Treasurer" });
    const replacement = createInvitation(db, { email: "leader@example.org", chapterId: "durham", invitedBy: "Treasurer" });
    const firstRow = db.prepare("SELECT provider_status AS status FROM notifications WHERE invitation_id=?").get(first.id) as { status: string };
    assert.equal(firstRow.status, "suppressed");

    assert.equal(revokeInvitation(db, replacement.id, "durham"), true);
    assert.equal(pendingNotifications(db).some((item) => item.toEmail === "leader@example.org"), false);

    const accepted = createInvitation(db, { email: "accepted@example.org", chapterId: "durham", invitedBy: "Treasurer" });
    assert.ok(acceptInvitation(db, accepted.token, { email: "accepted@example.org", name: "Leader", googleSub: "accepted-sub" }));
    assert.equal(pendingNotifications(db).some((item) => item.toEmail === "accepted@example.org"), false);

    const expired = createInvitation(db, { email: "expired@example.org", chapterId: "durham", invitedBy: "Treasurer" });
    db.prepare("UPDATE chapter_invitations SET expires_at='2020-01-01T00:00:00.000Z' WHERE id=?").run(expired.id);
    assert.equal(pendingNotifications(db).some((item) => item.toEmail === "expired@example.org"), false);
    db.close();
  });

  it("will not cancel an invitation belonging to another chapter", () => {
    const db = openMemoryDb();
    chapter(db);
    db.prepare(
      "INSERT INTO chapters (id, name, aliases, status, is_national, notes) VALUES ('ucl', 'UCL', '', 'active', 0, '')",
    ).run();
    const durham = createInvitation(db, { email: "leader@example.org", chapterId: "durham", invitedBy: "Treasurer" });

    assert.equal(revokeInvitation(db, durham.id, "ucl"), false);
    assert.deepEqual(listPendingInvitations(db, { chapterId: "durham" }).map((i) => i.id), [durham.id]);
    db.close();
  });

  it("accepts only the exact invited Google email", () => {
    const db = openMemoryDb();
    chapter(db);
    const invite = createInvitation(db, { email: "leader@example.org", chapterId: "durham", invitedBy: "Treasurer" });
    assert.equal(acceptInvitation(db, invite.token, { email: "someone-else@example.org", name: "Wrong", googleSub: "wrong" }), undefined);
    const accepted = acceptInvitation(db, invite.token, { email: "LEADER@example.org", name: "Leader", googleSub: "leader-sub" });
    assert.equal(accepted?.chapterId, "durham");
    assert.equal(membershipState(membershipForUser(db, accepted!.userId, "durham")!), "invited");
    db.close();
  });

  /**
   * Chapter leaders are students on personal addresses, so an invitation must
   * bind to the exact address the Treasurer typed and to nothing else — not to
   * a domain. Any Google account can be invited; only the invited one can
   * accept. If a future change adds a domain allowlist, this fails.
   */
  it("binds an invitation to the exact address, whatever the email domain", () => {
    const db = openMemoryDb();
    chapter(db);
    for (const email of ["leader@example.com", "leader@example.ac.uk", "leader@example.net", "leader@raise.example.org"]) {
      const invite = createInvitation(db, { email, chapterId: "durham", invitedBy: "Treasurer" });
      assert.equal(invite.email, email, `${email} must be invitable`);
      assert.equal(
        acceptInvitation(db, invite.token, { email: email.replace("leader@", "someone.else@"), name: "Wrong", googleSub: `wrong-${email}` }),
        undefined,
        `a different address at the same domain as ${email} must not accept`,
      );
    }

    // A Raise staff address carries no privilege over someone else's invitation.
    const personal = createInvitation(db, { email: "sam.patel@example.com", chapterId: "durham", invitedBy: "Treasurer" });
    assert.equal(
      acceptInvitation(db, personal.token, { email: "treasurer@raise.example.org", name: "Staff", googleSub: "staff-sub" }),
      undefined,
    );
    const accepted = acceptInvitation(db, personal.token, { email: "sam.patel@example.com", name: "Sam", googleSub: "sam-sub" });
    assert.equal(accepted?.chapterId, "durham", "the invited personal address must be able to accept");
    db.close();
  });

  it("always chooses the next 1 August at 00:00 UTC", () => {
    assert.equal(nextChapterAccessCutoff("2026-07-31T23:59:59.999Z"), "2026-08-01T00:00:00.000Z");
    assert.equal(nextChapterAccessCutoff("2026-08-01T00:00:00.000Z"), "2027-08-01T00:00:00.000Z");
    assert.equal(nextChapterAccessCutoff("2026-12-15T12:00:00.000Z"), "2027-08-01T00:00:00.000Z");
  });

  it("revokes chapter access at the cutoff even when training remains current", () => {
    const db = openMemoryDb();
    chapter(db);
    const invite = createInvitation(db, { email: "leader@example.org", chapterId: "durham", invitedBy: "Treasurer" });
    const accepted = acceptInvitation(db, invite.token, { email: "leader@example.org", name: "Leader", googleSub: "leader-sub" })!;
    assert.equal(
      activateMembershipFromTraining(db, "leader@example.org", "durham", completion(db, "leader@example.org"), "2026-08-12T10:00:00.000Z"),
      true,
    );
    const before = membershipForUser(db, accepted.userId, "durham")!;
    assert.equal(before.expiresAt, "2027-08-01T00:00:00.000Z");
    assert.equal(membershipState(before, "2027-07-31T23:59:59.999Z"), "training_due");
    assert.equal(revokeExpiredChapterMemberships(db, "2027-08-01T00:00:00.000Z"), 1);
    const revoked = membershipForUser(db, accepted.userId, "durham")!;
    assert.equal(membershipState(revoked), "revoked");
    assert.equal(revoked.revokedAt, "2027-08-01T00:00:00.000Z");
    const training = db.prepare("SELECT expires_on AS expiresOn FROM training_completions WHERE email = ?").get("leader@example.org") as { expiresOn: string };
    assert.equal(training.expiresOn, "2027-08-12");
    db.close();
  });

  it("queues annual access reminders once at 30 and 7 days", () => {
    const db = openMemoryDb();
    chapter(db);
    const invite = createInvitation(db, { email: "leader@example.org", chapterId: "durham", invitedBy: "Treasurer" });
    const accepted = acceptInvitation(db, invite.token, { email: "leader@example.org", name: "Leader", googleSub: "leader-sub" })!;
    activateMembershipFromTraining(db, "leader@example.org", "durham", completion(db, "leader@example.org"), "2026-08-12T10:00:00.000Z");
    assert.ok(accepted.userId > 0);
    assert.equal(queueChapterAccessReminders(db, "2027-07-02T00:00:00.000Z"), 1);
    assert.equal(queueChapterAccessReminders(db, "2027-07-02T12:00:00.000Z"), 0);
    assert.equal(queueChapterAccessReminders(db, "2027-07-25T00:00:00.000Z"), 1);
    const reminders = db.prepare("SELECT subject, body FROM notifications WHERE kind = 'training_reminder'").all() as unknown as Array<{ subject: string; body: string }>;
    assert.equal(reminders.length, 2);
    assert.ok(reminders.every((item) => item.body.includes("revoked automatically on 1 August")));
    db.close();
  });
});

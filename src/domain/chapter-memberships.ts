import { randomBytes } from "node:crypto";
import type { Db } from "../db/index.ts";
import { nowIso, transact } from "../db/index.ts";
import { getUserByEmail, getUserById, normaliseEmail, recordLogin, upsertUser } from "./users.ts";
import { queueNotification } from "./notifications.ts";

export type ChapterMembership = {
  readonly id: number;
  readonly userId: number;
  readonly chapterId: string;
  readonly chapterName: string;
  readonly email: string;
  readonly name: string;
  readonly activatedAt: string | undefined;
  readonly expiresAt: string | undefined;
  readonly revokedAt: string | undefined;
  readonly lastSignedInAt: string | undefined;
};

export type ChapterInvitation = {
  readonly id: number;
  readonly token: string;
  readonly email: string;
  readonly chapterId: string;
  readonly chapterName: string;
  readonly expiresAt: string;
  readonly acceptedAt: string | undefined;
  readonly revokedAt: string | undefined;
};

const MEMBERSHIP_COLUMNS = `
  cm.id, cm.user_id AS userId, cm.chapter_id AS chapterId, c.name AS chapterName,
  u.email, u.name, cm.activated_at AS activatedAt, cm.expires_at AS expiresAt,
  cm.revoked_at AS revokedAt, cm.last_signed_in_at AS lastSignedInAt
`;

type RawMembership = {
  id: number; userId: number; chapterId: string; chapterName: string; email: string; name: string;
  activatedAt: string | null; expiresAt: string | null; revokedAt: string | null; lastSignedInAt: string | null;
};

function mapMembership(row: RawMembership): ChapterMembership {
  return { ...row, activatedAt: row.activatedAt ?? undefined, expiresAt: row.expiresAt ?? undefined,
    revokedAt: row.revokedAt ?? undefined, lastSignedInAt: row.lastSignedInAt ?? undefined };
}

export function listMemberships(db: Db, filter: { userId?: number; chapterId?: string } = {}): ChapterMembership[] {
  const clauses: string[] = [];
  const params: (number | string)[] = [];
  if (filter.userId !== undefined) { clauses.push("cm.user_id = ?"); params.push(filter.userId); }
  if (filter.chapterId !== undefined) { clauses.push("cm.chapter_id = ?"); params.push(filter.chapterId); }
  const rows = db.prepare(`SELECT ${MEMBERSHIP_COLUMNS} FROM chapter_memberships cm JOIN users u ON u.id = cm.user_id JOIN chapters c ON c.id = cm.chapter_id ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY c.name, u.email`).all(...params) as unknown as RawMembership[];
  return rows.map(mapMembership);
}

export function membershipForUser(db: Db, userId: number, chapterId: string): ChapterMembership | undefined {
  const row = db.prepare(`SELECT ${MEMBERSHIP_COLUMNS} FROM chapter_memberships cm JOIN users u ON u.id = cm.user_id JOIN chapters c ON c.id = cm.chapter_id WHERE cm.user_id = ? AND cm.chapter_id = ?`).get(userId, chapterId) as unknown as RawMembership | undefined;
  return row === undefined ? undefined : mapMembership(row);
}

export function membershipState(membership: ChapterMembership, at = nowIso()): "active" | "training_due" | "expired" | "revoked" | "invited" {
  if (membership.revokedAt !== undefined) return "revoked";
  if (membership.expiresAt === undefined || membership.activatedAt === undefined) return "invited";
  if (membership.expiresAt <= at) return "expired";
  if (Date.parse(membership.expiresAt) - Date.parse(at) <= 30 * 86_400_000) return "training_due";
  return "active";
}

/** Chapter access always ends at 00:00 UTC on the next 1 August. */
export function nextChapterAccessCutoff(completedAt: string): string {
  const date = new Date(completedAt);
  if (!Number.isFinite(date.getTime())) throw new Error("Invalid chapter activation time.");
  const year = date.getUTCFullYear();
  const thisCutoff = Date.UTC(year, 7, 1);
  return new Date(date.getTime() < thisCutoff ? thisCutoff : Date.UTC(year + 1, 7, 1)).toISOString();
}

/** Persist the annual cut-off so a valid cookie can never outlive access. */
export function revokeExpiredChapterMemberships(db: Db, at = nowIso()): number {
  const result = db
    .prepare(
      `UPDATE chapter_memberships
          SET revoked_at = expires_at
        WHERE revoked_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?`,
    )
    .run(at);
  return Number(result.changes);
}

/** Queue one reminder per annual deadline; repeated scheduler ticks are no-ops. */
export function queueChapterAccessReminders(db: Db, at = nowIso()): number {
  const rows = db.prepare(
    `SELECT cm.id, cm.expires_at AS expiresAt, u.email, c.name AS chapterName
       FROM chapter_memberships cm
       JOIN users u ON u.id = cm.user_id
       JOIN chapters c ON c.id = cm.chapter_id
      WHERE cm.revoked_at IS NULL AND cm.activated_at IS NOT NULL
        AND CAST(julianday(date(cm.expires_at)) - julianday(date(?)) AS INTEGER) IN (30, 7)`,
  ).all(at) as unknown as Array<{ id: number; expiresAt: string; email: string; chapterName: string }>;
  let queued = 0;
  for (const row of rows) {
    const days = Math.round((Date.parse(row.expiresAt) - Date.parse(at)) / 86_400_000);
    const subject = `${row.chapterName} chapter access ends in ${days} days`;
    const exists = db.prepare(
      "SELECT 1 FROM notifications WHERE kind = 'training_reminder' AND to_email = ? AND subject = ? LIMIT 1",
    ).get(row.email, subject);
    if (exists !== undefined) continue;
    queueNotification(db, {
      kind: "training_reminder",
      toEmail: row.email,
      subject,
      body: `Your ${row.chapterName} chapter portal access will be revoked automatically on 1 August. Ask the national team for a new invitation if you will remain an approved chapter leader.`,
    });
    queued += 1;
  }
  return queued;
}

export function activeMembershipForUser(db: Db, userId: number, chapterId: string, at = nowIso()): ChapterMembership | undefined {
  const membership = membershipForUser(db, userId, chapterId);
  if (membership === undefined) return undefined;
  const state = membershipState(membership, at);
  return state === "active" || state === "training_due" ? membership : undefined;
}

export function activeMembershipsForUser(db: Db, userId: number, at = nowIso()): ChapterMembership[] {
  return listMemberships(db, { userId }).filter((membership) => {
    const state = membershipState(membership, at);
    return state === "active" || state === "training_due";
  });
}

type RawInvitation = { id: number; token: string; email: string; chapterId: string; chapterName: string; expiresAt: string; acceptedAt: string | null; revokedAt: string | null };

export function invitationByToken(db: Db, token: string): ChapterInvitation | undefined {
  const row = db.prepare(`SELECT ci.id, ci.token, ci.email, ci.chapter_id AS chapterId, c.name AS chapterName, ci.expires_at AS expiresAt, ci.accepted_at AS acceptedAt, ci.revoked_at AS revokedAt FROM chapter_invitations ci JOIN chapters c ON c.id = ci.chapter_id WHERE ci.token = ?`).get(token) as unknown as RawInvitation | undefined;
  return row === undefined ? undefined : { ...row, acceptedAt: row.acceptedAt ?? undefined, revokedAt: row.revokedAt ?? undefined };
}

/** Active, unused invitations for the staff-only chapter access screen. */
export function listPendingInvitations(
  db: Db,
  filter: { chapterId?: string } = {},
  at = nowIso(),
): ChapterInvitation[] {
  const chapterFilter = filter.chapterId === undefined ? "" : " AND ci.chapter_id = ?";
  const params = filter.chapterId === undefined ? [at] : [at, filter.chapterId];
  const rows = db.prepare(
    `SELECT ci.id, ci.token, ci.email, ci.chapter_id AS chapterId, c.name AS chapterName,
            ci.expires_at AS expiresAt, ci.accepted_at AS acceptedAt, ci.revoked_at AS revokedAt
       FROM chapter_invitations ci
       JOIN chapters c ON c.id = ci.chapter_id
      WHERE ci.accepted_at IS NULL AND ci.revoked_at IS NULL AND ci.expires_at >= ?${chapterFilter}
      ORDER BY c.name, ci.created_at DESC, ci.id DESC`,
  ).all(...params) as unknown as RawInvitation[];
  return rows.map((row) => ({
    ...row,
    acceptedAt: row.acceptedAt ?? undefined,
    revokedAt: row.revokedAt ?? undefined,
  }));
}

/**
 * Withdraw an invitation that has not been used — the fix for a mistyped
 * address, whose link would otherwise stay live for seven days. Reissuing only
 * supersedes an invitation for the *same* address, so a typo cannot be undone
 * by inviting again.
 *
 * Scoped to the chapter so a stale page cannot revoke another chapter's
 * invitation, and never touches one already accepted: that leader's access is
 * governed by their membership, which is revoked separately.
 */
export function revokeInvitation(db: Db, id: number, chapterId: string, at = nowIso()): boolean {
  return transact(db, () => {
    const result = db
      .prepare(
        `UPDATE chapter_invitations
            SET revoked_at = ?
          WHERE id = ? AND chapter_id = ? AND accepted_at IS NULL AND revoked_at IS NULL`,
      )
      .run(at, id, chapterId);
    if (Number(result.changes) === 1) {
      db.prepare(
        `UPDATE notifications
            SET suppressed_at=?,suppression_reason='Invitation revoked before delivery.',provider_status='suppressed'
          WHERE invitation_id=? AND sent_at IS NULL AND suppressed_at IS NULL`,
      ).run(at, id);
    }
    return Number(result.changes) === 1;
  });
}

export function createInvitation(db: Db, input: { email: string; chapterId: string; invitedBy: string; publicUrl?: string }): ChapterInvitation {
  const email = normaliseEmail(input.email);
  if (email === "") throw new Error("Enter the leader's email address.");
  const chapter = db.prepare(`SELECT name FROM chapters WHERE id = ? AND status = 'active'`).get(input.chapterId) as { name: string } | undefined;
  if (chapter === undefined) throw new Error("Choose an active chapter.");
  const token = randomBytes(32).toString("base64url");
  const createdAt = nowIso();
  const expiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString();
  let id = 0;
  transact(db, () => {
    const superseded = db.prepare(
      `SELECT id FROM chapter_invitations
        WHERE email=? AND chapter_id=? AND accepted_at IS NULL AND revoked_at IS NULL`,
    ).all(email, input.chapterId) as unknown as Array<{ id: number }>;
    db.prepare(`UPDATE chapter_invitations SET revoked_at = ? WHERE email = ? AND chapter_id = ? AND accepted_at IS NULL AND revoked_at IS NULL`).run(createdAt, email, input.chapterId);
    for (const old of superseded) {
      db.prepare(
        `UPDATE notifications
            SET suppressed_at=?,suppression_reason='Invitation replaced before delivery.',provider_status='suppressed'
          WHERE invitation_id=? AND sent_at IS NULL AND suppressed_at IS NULL`,
      ).run(createdAt, old.id);
    }
    const result = db.prepare(`INSERT INTO chapter_invitations (token,email,chapter_id,invited_by,created_at,expires_at) VALUES (?,?,?,?,?,?)`).run(token, email, input.chapterId, input.invitedBy, createdAt, expiresAt);
    id = Number(result.lastInsertRowid);
    const root = (input.publicUrl ?? "").replace(/\/$/, "");
    const link = `${root}/invite/${token}`;
    queueNotification(db, { kind: "chapter_invitation", toEmail: email, invitationId: id, subject: `Your ${chapter.name} Raise chapter portal`, body: `You have been invited to the ${chapter.name} chapter portal. Sign in with ${email}: ${link}\n\nThis invitation expires in 7 days.` });
  });
  return { id, token, email, chapterId: input.chapterId, chapterName: chapter.name, expiresAt, acceptedAt: undefined, revokedAt: undefined };
}

export function acceptInvitation(db: Db, token: string, identity: { email: string; name: string; googleSub: string }): { userId: number; chapterId: string } | undefined {
  const invitation = invitationByToken(db, token);
  const now = nowIso();
  if (invitation === undefined || invitation.revokedAt !== undefined || invitation.acceptedAt !== undefined || invitation.expiresAt < now) return undefined;
  if (normaliseEmail(invitation.email) !== normaliseEmail(identity.email)) return undefined;
  return transact(db, () => {
    let user = getUserByEmail(db, identity.email);
    const userId = user?.id ?? upsertUser(db, { email: identity.email, name: identity.name, role: "viewer", notes: "Chapter leader" });
    if (!recordLogin(db, userId, identity.googleSub)) throw new Error("This Google account does not match the invited account.");
    user = getUserById(db, userId);
    if (user === undefined || !user.active) throw new Error("This account is not active.");
    db.prepare(`INSERT INTO chapter_memberships (user_id,chapter_id,invited_by,invitation_id,created_at) VALUES (?,?,?,?,?) ON CONFLICT(user_id,chapter_id) DO UPDATE SET invited_by=excluded.invited_by, invitation_id=excluded.invitation_id, revoked_at=NULL`).run(userId, invitation.chapterId, "invitation", invitation.id, now);
    db.prepare(`UPDATE chapter_invitations SET accepted_at = ? WHERE id = ?`).run(now, invitation.id);
    db.prepare(
      `UPDATE notifications
          SET suppressed_at=?,suppression_reason='Invitation accepted before queued delivery.',provider_status='suppressed'
        WHERE invitation_id=? AND sent_at IS NULL AND suppressed_at IS NULL`,
    ).run(now, invitation.id);
    return { userId, chapterId: invitation.chapterId };
  });
}

export function activateMembershipFromTraining(db: Db, email: string, chapterId: string, completionId: number, completedAt = nowIso()): boolean {
  const user = getUserByEmail(db, email);
  if (user === undefined) return false;
  const expiresAt = nextChapterAccessCutoff(completedAt);
  const result = db.prepare(`UPDATE chapter_memberships SET latest_training_completion_id = ?, activated_at = COALESCE(activated_at, ?), expires_at = ? WHERE user_id = ? AND chapter_id = ? AND revoked_at IS NULL`).run(completionId, completedAt, expiresAt, user.id, chapterId);
  return Number(result.changes) === 1;
}

export function markMembershipSignedIn(db: Db, userId: number, chapterId: string): void {
  const now = nowIso();
  transact(db, () => {
    db.prepare(`UPDATE chapter_memberships SET last_signed_in_at = ? WHERE user_id = ? AND chapter_id = ?`).run(now, userId, chapterId);
    if (activeMembershipForUser(db, userId, chapterId, now) !== undefined) {
      db.prepare(`UPDATE chapter_tokens SET revoked = 1 WHERE chapter_id = ? AND revoked = 0`).run(chapterId);
    }
  });
}

/** Revoke exactly one user's access to exactly one chapter, with an audit reason. */
export function revokeMembership(
  db: Db,
  input: { readonly membershipId: number; readonly chapterId: string; readonly actor: string; readonly reason: string },
): boolean {
  if (input.reason.trim().length < 5) throw new Error("Record why this chapter membership is being revoked.");
  return transact(db, () => {
    const membership = db.prepare(
      "SELECT id,user_id AS userId FROM chapter_memberships WHERE id=? AND chapter_id=? AND revoked_at IS NULL",
    ).get(input.membershipId, input.chapterId) as { id: number; userId: number } | undefined;
    if (membership === undefined) return false;
    const at = nowIso();
    db.prepare("UPDATE chapter_memberships SET revoked_at=? WHERE id=? AND chapter_id=?")
      .run(at, membership.id, input.chapterId);
    db.prepare(
      `INSERT INTO chapter_membership_events (membership_id,occurred_at,actor,action,reason)
       VALUES (?,?,?,'revoked',?)`,
    ).run(membership.id, at, input.actor, input.reason.trim());
    db.prepare(
      `UPDATE payees SET access_removed_at=?,updated_at=?
        WHERE owner_user_id=? AND chapter_id=? AND access_removed_at IS NULL`,
    ).run(at, at, membership.userId, input.chapterId);
    return true;
  });
}

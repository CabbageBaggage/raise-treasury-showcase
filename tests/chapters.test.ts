import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { openMemoryDb } from "../src/db/index.ts";
import { acceptInvitation, createInvitation } from "../src/domain/chapter-memberships.ts";
import { createChapter, listChapterRecords } from "../src/domain/chapters.ts";
import { chaptersRoutes } from "../src/web/pages/chapters.ts";
import type { Ctx } from "../src/web/server.ts";

function renderChapters(db: ReturnType<typeof openMemoryDb>): string {
  const route = chaptersRoutes.find((candidate) => candidate.method === "GET" && candidate.path === "/chapters");
  assert.ok(route !== undefined);
  assert.equal(route.access, "treasurer", "invitation tokens must remain on the protected staff screen");
  let markup = "";
  route.handle({
    db,
    query: new URLSearchParams(),
    html(page: string) { markup = page; },
  } as unknown as Ctx);
  return markup;
}

async function revokeViaRoute(
  db: ReturnType<typeof openMemoryDb>,
  chapterId: string,
  invitationId: number | string,
): Promise<{ redirect?: string; status?: number; markup: string }> {
  const route = chaptersRoutes.find(
    (candidate) => candidate.method === "POST" && candidate.path === "/chapters/:id/invitations/:invitationId/revoke",
  );
  assert.ok(route !== undefined, "the cancel route must exist");
  assert.equal(route.access, "treasurer", "only national staff may cancel an invitation");
  const result: { redirect?: string; status?: number; markup: string } = { markup: "" };
  await route.handle({
    db,
    params: { id: chapterId, invitationId: String(invitationId) },
    query: new URLSearchParams(),
    form: async () => ({}),
    redirect(to: string) { result.redirect = to; },
    html(page: string, status?: number) {
      result.markup = page;
      if (status !== undefined) result.status = status;
    },
  } as unknown as Ctx);
  return result;
}

describe("chapter account creation", () => {
  it("creates a normal chapter with a stable slug and lists it live", () => {
    const db = openMemoryDb();
    const chapter = createChapter(db,{name:"  York Students  ",status:"active",startedOn:"2026-08-14",notes:"New team"});
    assert.equal(chapter.id,"york-students");
    assert.equal(chapter.name,"York Students");
    assert.deepEqual(listChapterRecords(db).map((row)=>row.id),["york-students"]);
    db.close();
  });

  it("rejects duplicate names, invalid dates, closed creation, and National", () => {
    const db = openMemoryDb();
    createChapter(db,{name:"York"});
    assert.throws(()=>createChapter(db,{name:"YORK"}),/already exists/);
    assert.throws(()=>createChapter(db,{name:"Bath",startedOn:"2026-02-31"}),/valid start date/);
    assert.throws(()=>createChapter(db,{name:"Bath",status:"closed"}),/active or dormant/);
    assert.throws(()=>createChapter(db,{name:"National"}),/protected/);
    db.close();
  });

  it("keeps a pending invitation visible and copyable until it is accepted", () => {
    const db = openMemoryDb();
    createChapter(db, { name: "Durham" });
    const invitation = createInvitation(db, {
      email: "leader@example.org",
      chapterId: "durham",
      invitedBy: "Treasurer",
      publicUrl: "https://treasury.example.org",
    });

    const pending = renderChapters(db);
    assert.match(pending, /No leader has accepted yet\./);
    assert.match(pending, /Pending invitations/);
    assert.match(pending, /leader@example\.org/);
    assert.match(pending, /Expires \d{2}\/\d{2}\/\d{4}/);
    assert.match(pending, new RegExp(`/invite/${invitation.token}`));
    assert.match(pending, /data-copy-link="pending-invite-/);
    assert.match(pending, /src="\/assets\/share-links\.js"/);
    assert.doesNotMatch(pending, /No leaders invited yet\./);

    const accepted = acceptInvitation(db, invitation.token, {
      email: "leader@example.org",
      name: "Leader",
      googleSub: "google-leader",
    });
    assert.ok(accepted !== undefined);
    const afterAcceptance = renderChapters(db);
    assert.doesNotMatch(afterAcceptance, new RegExp(invitation.token));
    assert.doesNotMatch(afterAcceptance, /Pending invitations/);
    assert.match(afterAcceptance, /leader@example\.org/);
    assert.match(afterAcceptance, /<span class="pill">invited<\/span>/);
    db.close();
  });

  it("shows a provider delivery or bounce outcome for an invitation", () => {
    const db = openMemoryDb();
    createChapter(db, { name: "Durham" });
    const invitation = createInvitation(db, { email: "leader@example.org", chapterId: "durham", invitedBy: "Treasurer" });
    db.prepare("UPDATE notifications SET sent_at='2026-09-29T18:00:00Z', provider_status='delivered' WHERE invitation_id=?").run(invitation.id);
    assert.match(renderChapters(db), /Email delivery reported by Resend/);
    db.prepare("UPDATE notifications SET provider_status='bounced' WHERE invitation_id=?").run(invitation.id);
    assert.match(renderChapters(db), /Resend reported email bounced/);
    assert.doesNotMatch(renderChapters(db), /Delivery has not been confirmed/);
    db.close();
  });

  it("offers a cancel control that removes a mistyped invitation from the page", async () => {
    const db = openMemoryDb();
    createChapter(db, { name: "Durham" });
    const typo = createInvitation(db, { email: "wrogn@example.org", chapterId: "durham", invitedBy: "Treasurer" });
    const correct = createInvitation(db, { email: "right@example.org", chapterId: "durham", invitedBy: "Treasurer" });

    const before = renderChapters(db);
    assert.match(before, new RegExp(`action="/chapters/durham/invitations/${typo.id}/revoke"`));
    assert.match(before, /Cancel invitation/);
    // CSP forbids inline handlers, so confirmation must be data-driven.
    assert.match(before, /data-confirm="Cancel the invitation for wrogn@example\.org[^"]*"/);
    assert.doesNotMatch(before, /onsubmit=/);

    const cancelled = await revokeViaRoute(db, "durham", typo.id);
    assert.equal(cancelled.redirect, "/chapters?cancelled=1");

    const after = renderChapters(db);
    assert.doesNotMatch(after, new RegExp(typo.token), "the cancelled link must disappear");
    assert.doesNotMatch(after, /wrogn@example\.org/);
    assert.match(after, new RegExp(correct.token), "the correct invitation must survive");
    db.close();
  });

  it("refuses to cancel across chapters or twice, without a redirect", async () => {
    const db = openMemoryDb();
    createChapter(db, { name: "Durham" });
    createChapter(db, { name: "UCL" });
    const invitation = createInvitation(db, { email: "leader@example.org", chapterId: "durham", invitedBy: "Treasurer" });

    const foreign = await revokeViaRoute(db, "ucl", invitation.id);
    assert.equal(foreign.redirect, undefined, "a foreign chapter must not succeed");
    assert.equal(foreign.status, 400);
    assert.match(renderChapters(db), new RegExp(invitation.token), "the invitation must be untouched");

    assert.equal((await revokeViaRoute(db, "durham", invitation.id)).redirect, "/chapters?cancelled=1");
    assert.equal((await revokeViaRoute(db, "durham", invitation.id)).status, 400, "cancelling twice must not redirect");
    assert.equal((await revokeViaRoute(db, "durham", "not-a-number")).status, 400);
    db.close();
  });
});

describe('invitation success status', () => {
  it('protects the status route and binds it to the chapter without leaking the invitation token', async () => {
    const db = openMemoryDb();
    createChapter(db, { name: 'Durham' });
    const invitation = createInvitation(db, { email: 'leader@example.org', chapterId: 'durham', invitedBy: 'Treasurer' });
    const route = chaptersRoutes.find(r => r.path === '/chapters/:id/invitations/:invitationId/status');
    assert.ok(route); assert.equal(route.access, 'treasurer');
    let status = 200; let body = '';
    const ctx = { db, params: { id: 'ucl', invitationId: String(invitation.id) }, res: { setHeader() {}, end(s: string) { body = s; } }, text(s: string, code: number) { body = s; status = code; } };
    await route.handle(ctx as unknown as Ctx); assert.equal(status, 404);
    ctx.params.id = 'durham'; await route.handle(ctx as unknown as Ctx);
    assert.equal(JSON.parse(body).title, 'Invitation created'); assert.ok(!body.includes(invitation.token));
    db.prepare("UPDATE notifications SET sent_at='2026-09-30T14:00:00Z',provider_status='delivered' WHERE invitation_id=?").run(invitation.id);
    await route.handle(ctx as unknown as Ctx); assert.equal(JSON.parse(body).title, 'Invitation delivered');
    db.prepare("UPDATE notifications SET provider_status='bounced' WHERE invitation_id=?").run(invitation.id);
    await route.handle(ctx as unknown as Ctx); assert.equal(JSON.parse(body).title, 'Email could not be delivered');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notifications').get()?.n, 1);
    db.close();
  });
});

import type { Db } from "../../db/index.ts";
import { nowIso, transact } from "../../db/index.ts";
import type { Route } from "../server.ts";
import { banner, esc, layout, money, table, TREASURER_NAV } from "../html.ts";
import { formatUkDate } from "../../core/dates.ts";
import { FUND_LABELS, type Fund } from "../../domain/funds.ts";
import { chapterBalances, type ChapterBalance } from "../../domain/balances.ts";
import {
  createInvitation,
  listMemberships,
  listPendingInvitations,
  membershipState,
  revokeInvitation,
  revokeMembership,
  type ChapterInvitation,
} from "../../domain/chapter-memberships.ts";
import { createChapter, type ChapterStatus } from "../../domain/chapters.ts";
import { dispatchPending } from "../../domain/notifications.ts";
import { resendConfigured } from "../../ops/resend.ts";

/**
 * The chapter registry: status, balances, and portal links. Portal links are
 * displayed here but the portal page itself lives in src/web/pages/portal.ts;
 * the URL shape assumed here is /portal/:token,
 * matching how server.ts describes a chapter token arriving in the path.
 */

type ChapterRow = {
  readonly chapterId: string;
  readonly name: string;
  readonly status: string;
};

type TokenRow = {
  readonly token: string;
  readonly chapterId: string;
  readonly expiresAt: string;
};

const STATUSES = ["active", "dormant", "closed"] as const;

function allChapters(db: Db): ChapterRow[] {
  return db
    .prepare(
      `SELECT id AS chapterId, name, status FROM chapters
       ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'dormant' THEN 1 ELSE 2 END, name`,
    )
    .all() as unknown as ChapterRow[];
}

function currentTokens(db: Db): Map<string, TokenRow> {
  const rows = db
    .prepare(
      `SELECT token, chapter_id AS chapterId, expires_at AS expiresAt
       FROM chapter_tokens WHERE revoked = 0 ORDER BY issued_at DESC`,
    )
    .all() as unknown as TokenRow[];
  const map = new Map<string, TokenRow>();
  for (const row of rows) {
    if (!map.has(row.chapterId)) map.set(row.chapterId, row);
  }
  return map;
}

function chapterTotalPence(db: Db, chapterId: string): number {
  const row = db
    .prepare(`SELECT CAST(COALESCE(SUM(amount_pence), 0) AS INTEGER) AS total FROM ledger_entries WHERE chapter_id = ?`)
    .get(chapterId) as { total: number };
  return row.total;
}

/**
 * Takes the already-loaded balance set rather than querying per row: this is
 * called once per chapter, and re-running the full ledger aggregate for each
 * one made the page cost grow with the registry for no reason.
 */
function balanceCell(balances: readonly ChapterBalance[], chapterId: string): string {
  const rows = balances.filter((balance) => balance.chapterId === chapterId);
  if (rows.length === 0) return money(0);
  if (rows.length === 1) {
    const only = rows[0];
    return only === undefined ? money(0) : money(only.balancePence);
  }
  const lines = rows.map(
    (balance) => `${esc(FUND_LABELS[balance.fund as Fund] ?? balance.fund)}: ${money(balance.balancePence)}`,
  );
  const total = rows.reduce((sum, balance) => sum + balance.balancePence, 0);
  return `${lines.join("<br>")}<br><strong>Total: ${money(total)}</strong>`;
}

function statusForm(chapter: ChapterRow): string {
  const options = STATUSES.map(
    (status) => `<option value="${status}"${status === chapter.status ? " selected" : ""}>${status}</option>`,
  ).join("");
  return `
    <form method="post" action="/chapters/${esc(chapter.chapterId)}/status">
      <select name="status" aria-label="Status for ${esc(chapter.name)}">${options}</select>
      <input name="note" maxlength="1000" placeholder="Reason / closing balance disposition">
      <button type="submit" class="secondary">Update</button>
    </form>
  `;
}

function invitationUrl(invitation: ChapterInvitation): string {
  const root = (process.env["RAISE_PUBLIC_URL"] ?? "").trim().replace(/\/$/, "");
  return `${root}/invite/${invitation.token}`;
}

function invitationDelivery(db: Db, invitationId: number): string {
  const row = db.prepare(`SELECT provider_status AS status, sent_at AS sentAt, attempts, last_error AS lastError
    FROM notifications WHERE invitation_id=? AND kind='chapter_invitation' ORDER BY id DESC LIMIT 1`).get(invitationId) as
    | { status: string; sentAt: string | null; attempts: number; lastError: string } | undefined;
  if (row === undefined) return "No email record found; share the link directly.";
  if (row.sentAt !== null) {
    if (row.status === "delivered") return `Email delivery reported by Resend. Inbox placement is not confirmed.`;
    if (["bounced", "complained", "failed"].includes(row.status)) return `Resend reported email ${row.status}. Copy the invitation link and check the address before sharing it.`;
    return `Email submitted to Resend on ${formatUkDate(row.sentAt)}. Delivery has not been confirmed.`;
  }
  if (row.status === "suppressed") return "Email was not sent because the invitation is no longer active.";
  if (!resendConfigured()) return "Email delivery is off or not configured. Copy the invitation link to share it directly.";
  if (row.attempts > 0) return `Email has not been submitted yet (${row.attempts} attempt${row.attempts === 1 ? "" : "s"}). ${row.lastError ? `Last error: ${row.lastError}` : "The queue will retry."}`;
  return "Email queued for delivery. This does not confirm it reached the recipient.";
}

type DeliveryState = { title: string; message: string; terminal: boolean };
export function invitationState(db: Db, invitationId: number): DeliveryState {
  const row = db.prepare(`SELECT provider_id AS providerId, provider_status AS status, sent_at AS sentAt
    FROM notifications WHERE invitation_id=? AND kind='chapter_invitation' ORDER BY id DESC LIMIT 1`).get(invitationId) as
    { providerId: string | null; status: string; sentAt: string | null } | undefined;
  if (!row || row.status === 'suppressed') return { title: 'Invitation created', message: 'The email was not sent. You can share the invitation link below.', terminal: true };
  if (['bounced', 'failed', 'complained'].includes(row.status)) return { title: 'Email could not be delivered', message: 'Check the email address before trying again, or share the invitation link below.', terminal: true };
  const delivered = row.status === 'delivered' || (row.providerId && db.prepare(`SELECT 1 FROM notification_provider_events WHERE provider_email_id=? AND event_type='email.delivered' LIMIT 1`).get(row.providerId));
  if (delivered) return { title: 'Invitation delivered', message: 'The recipient’s email server has accepted the invitation. They can now use the link in their email to join their chapter.', terminal: true };
  if (row.sentAt) return { title: 'Invitation sent', message: 'Waiting for delivery confirmation. You can leave this page; the invitation will continue sending.', terminal: false };
  if (!resendConfigured()) return { title: 'Invitation created', message: 'Email sending is unavailable. Share the invitation link below.', terminal: true };
  return { title: 'Invitation created', message: 'Sending the email… You can leave this page; it will continue sending.', terminal: false };
}

function pendingInvitation(db: Db, invitation: ChapterInvitation): string {
  const inputId = `pending-invite-${invitation.id}`;
  return `<div class="pending-invitation">
    <p><strong>${esc(invitation.email)}</strong> <span class="pill warn">Pending</span><br><small>Expires ${esc(formatUkDate(invitation.expiresAt.slice(0, 10)))}</small><br><small>${esc(invitationDelivery(db, invitation.id))}</small></p>
    <p><a href="/chapters/${esc(invitation.chapterId)}/invitations/${invitation.id}">View delivery status</a></p>
    <div class="share-copy">
      <input id="${esc(inputId)}" value="${esc(invitationUrl(invitation))}" readonly aria-label="Invitation link for ${esc(invitation.email)}">
      <button type="button" data-copy-link="${esc(inputId)}">Copy</button>
    </div>
    <span class="copy-status" id="${esc(inputId)}-status" aria-live="polite"></span>
    <form method="post" action="/chapters/${esc(invitation.chapterId)}/invitations/${invitation.id}/revoke"
          data-confirm="Cancel the invitation for ${esc(invitation.email)}? Its link stops working immediately.">
      <button type="submit" class="secondary">Cancel invitation</button>
    </form>
  </div>`;
}

function accessCell(db: Db, chapter: ChapterRow, token: TokenRow | undefined): string {
  const memberships=listMemberships(db,{chapterId:chapter.chapterId});
  const invitations=listPendingInvitations(db,{chapterId:chapter.chapterId});
  const people=memberships.length===0
    ? `<p class="empty">${invitations.length === 0 ? "No leaders or pending invitations." : "No leader has accepted yet."}</p>`
    : `<ul>${memberships.map(m=>`<li>${esc(m.email)} <span class="pill">${esc(membershipState(m).replaceAll("_"," "))}</span>${m.revokedAt === undefined ? `<form method="post" action="/chapters/${esc(chapter.chapterId)}/memberships/${m.id}/revoke"><input name="reason" required minlength="5" maxlength="500" placeholder="Revocation reason"><button type="submit" class="secondary">Revoke this chapter access</button></form>` : ""}</li>`).join("")}</ul>`;
  const pending=invitations.length===0?"":`<p><strong>Pending invitations</strong></p>${invitations.map((invitation) => pendingInvitation(db, invitation)).join("")}`;
  const legacy = token === undefined ? "" : `<details><summary>Legacy link</summary><p><a href="/portal/${esc(token.token)}">Open legacy portal</a><br><small>Expires ${esc(formatUkDate(token.expiresAt.slice(0,10)))}</small></p></details>`;
  return `
    ${people}${pending}${legacy}
    ${chapter.status === "active" ? `<form method="post" action="/chapters/${esc(chapter.chapterId)}/invite">
      <label for="invite-${esc(chapter.chapterId)}">Leader email</label>
      <input id="invite-${esc(chapter.chapterId)}" type="email" name="email" required>
      <button type="submit" class="secondary">Invite leader</button>
    </form>` : `<p class="muted">Invitations are unavailable while this chapter is ${esc(chapter.status)}.</p>`}
  `;
}

function chaptersBody(db: Db, notice?: string): string {
  const chapters = allChapters(db);
  const tokens = currentTokens(db);
  const balances = chapterBalances(db);

  const rows = chapters.map((chapter) => [
    esc(chapter.name),
    esc(chapter.status),
    balanceCell(balances, chapter.chapterId),
    accessCell(db, chapter, tokens.get(chapter.chapterId)),
    statusForm(chapter),
  ]);

  return `
    ${notice ?? ""}
    <div class="status-line"><p class="subtitle">Balances, leaders, and annual access in one place.</p><a class="button" href="/chapters/new">Add chapter</a></div>
    ${table(["Chapter", "Status", "Balance by fund", "Leaders & access", "Change status"], rows)}
    <script type="module" src="/assets/share-links.js"></script>
  `;
}

function newChapterPage(ctx: Parameters<Route["handle"]>[0], error?: string, values: Record<string, string> = {}): void {
  ctx.html(layout({
    title: "Add chapter",
    subtitle: "Create the chapter account now; leaders and transactions can be added afterwards.",
    nav: TREASURER_NAV,
    active: "/chapters",
    body: `${error === undefined ? "" : banner("bad", `<p>${esc(error)}</p>`)}
      <form method="post" action="/chapters" class="card">
        <label for="chapter-name">Chapter name</label>
        <input id="chapter-name" name="name" required maxlength="80" autocomplete="organization" placeholder="e.g. York" value="${esc(values["name"] ?? "")}">
        <label for="chapter-status">Starting status</label>
        <select id="chapter-status" name="status">
          <option value="active"${values["status"] !== "dormant" ? " selected" : ""}>Active</option>
          <option value="dormant"${values["status"] === "dormant" ? " selected" : ""}>Dormant</option>
        </select>
        <label for="chapter-started">Start date <span class="muted">(optional)</span></label>
        <input id="chapter-started" type="date" name="startedOn" value="${esc(values["startedOn"] ?? "")}">
        <label for="chapter-notes">Internal note <span class="muted">(optional)</span></label>
        <textarea id="chapter-notes" name="notes" maxlength="1000" placeholder="Anything the finance team should know">${esc(values["notes"] ?? "")}</textarea>
        <p class="actions"><button type="submit">Create chapter</button><a href="/chapters">Cancel</a></p>
      </form>`,
  }), error === undefined ? 200 : 400);
}

export const chaptersRoutes: readonly Route[] = [
  {
    method: "GET",
    path: "/chapters",
    access: "treasurer",
    handle(ctx) {
      const createdId = ctx.query.get("created");
      const created = createdId === null ? undefined : ctx.db.prepare("SELECT name FROM chapters WHERE id = ?").get(createdId) as { name: string } | undefined;
      const notice = created !== undefined
        ? banner("ok", `<p><strong>${esc(created.name)}</strong> chapter created. You can now invite a leader.</p>`)
        : ctx.query.get("cancelled") === "1"
          ? banner("ok", `<p>Invitation cancelled. Its link no longer works — invite the correct address below.</p>`)
          : undefined;
      ctx.html(
        layout({
          title: "Chapters",
          nav: TREASURER_NAV,
          active: "/chapters",
          body: chaptersBody(ctx.db, notice),
        }),
      );
    },
  },
  {
    method: "GET",
    path: "/chapters/new",
    access: "treasurer",
    handle: (ctx) => newChapterPage(ctx),
  },
  {
    method: "POST",
    path: "/chapters",
    access: "treasurer",
    async handle(ctx) {
      const form = await ctx.form();
      try {
        const chapter = createChapter(ctx.db, {
          name: form["name"] ?? "",
          status: (form["status"] ?? "active") as ChapterStatus,
          startedOn: form["startedOn"] ?? "",
          notes: form["notes"] ?? "",
        });
        ctx.redirect(`/chapters?created=${encodeURIComponent(chapter.id)}`);
      } catch (error) {
        newChapterPage(ctx, error instanceof Error ? error.message : String(error), form);
      }
    },
  },
  {
    method: "POST",
    path: "/chapters/:id/status",
    access: "treasurer",
    async handle(ctx) {
      const chapterId = ctx.params["id"] ?? "";
      const form = await ctx.form();
      const status = form["status"] ?? "";
      const note = (form["note"] ?? "").trim();

      const existing = ctx.db.prepare(`SELECT id, name FROM chapters WHERE id = ?`).get(chapterId) as
        | { id: string; name: string }
        | undefined;

      if (existing === undefined) {
        ctx.html(
          layout({
            title: "Chapters",
            nav: TREASURER_NAV,
            active: "/chapters",
            body: chaptersBody(ctx.db, banner("bad", `<p>Unknown chapter.</p>`)),
          }),
          404,
        );
        return;
      }

      if (!(STATUSES as readonly string[]).includes(status)) {
        ctx.html(
          layout({
            title: "Chapters",
            nav: TREASURER_NAV,
            active: "/chapters",
            body: chaptersBody(ctx.db, banner("bad", `<p>"${esc(status)}" is not a valid status.</p>`)),
          }),
          400,
        );
        return;
      }

      if (status === "closed") {
        if (note.length < 10) {
          ctx.html(layout({ title:"Chapters",nav:TREASURER_NAV,active:"/chapters",body:chaptersBody(ctx.db,banner("bad",`<p>Record the closing balance disposition and reason (at least 10 characters).</p>`)) }),400);
          return;
        }
        const total = chapterTotalPence(ctx.db, chapterId);
        if (total !== 0) {
          ctx.html(
            layout({
              title: "Chapters",
              nav: TREASURER_NAV,
              active: "/chapters",
              body: chaptersBody(
                ctx.db,
                banner(
                  "bad",
                  `<p><strong>Cannot close ${esc(existing.name)}.</strong> It still holds ${money(total)} across its funds.
                   Deal with the residual balance first — transfer it to National, to another chapter, or to a designated
                   fund — then close the chapter.</p>`,
                ),
              ),
            }),
            400,
          );
          return;
        }
      }

      const at = nowIso();
      const closedOn = status === "closed" ? at.slice(0, 10) : null;
      transact(ctx.db, () => {
        ctx.db.prepare(`UPDATE chapters SET status = ?, closed_on = ? WHERE id = ?`).run(status, closedOn, chapterId);
        ctx.db.prepare(`INSERT INTO chapter_events (chapter_id,occurred_at,actor,action,note) VALUES (?,?,?,?,?)`)
          .run(chapterId, at, ctx.actor ?? "", status === "closed" ? "closed" : "status_changed", note);
        if (status === "closed") {
          ctx.db.prepare("UPDATE chapter_memberships SET revoked_at=? WHERE chapter_id=? AND revoked_at IS NULL").run(at, chapterId);
          ctx.db.prepare("UPDATE chapter_invitations SET revoked_at=? WHERE chapter_id=? AND revoked_at IS NULL").run(at, chapterId);
          ctx.db.prepare("UPDATE chapter_tokens SET revoked=1 WHERE chapter_id=?").run(chapterId);
          ctx.db.prepare("UPDATE payees SET access_removed_at=?,updated_at=? WHERE chapter_id=? AND owner_user_id IS NOT NULL AND access_removed_at IS NULL")
            .run(at, at, chapterId);
        }
      });
      ctx.redirect("/chapters");
    },
  },
  {
    method: "POST",
    path: "/chapters/:id/memberships/:membershipId/revoke",
    access: "treasurer",
    async handle(ctx) {
      const form = await ctx.form();
      try {
        const ok = revokeMembership(ctx.db, {
          membershipId: Number(ctx.params["membershipId"] ?? ""),
          chapterId: ctx.params["id"] ?? "",
          actor: ctx.actor ?? "",
          reason: form["reason"] ?? "",
        });
        if (!ok) throw new Error("That active membership does not belong to this chapter.");
        ctx.redirect("/chapters?revoked=1");
      } catch (error) {
        ctx.html(layout({ title:"Chapters",nav:TREASURER_NAV,active:"/chapters",body:chaptersBody(ctx.db,banner("bad",`<p>${esc(error instanceof Error ? error.message : String(error))}</p>`)) }),400);
      }
    },
  },
  {
    method: "POST",
    path: "/chapters/:id/invitations/:invitationId/revoke",
    access: "treasurer",
    async handle(ctx) {
      await ctx.form();
      const chapterId = ctx.params["id"] ?? "";
      const invitationId = Number(ctx.params["invitationId"] ?? "");
      if (!Number.isInteger(invitationId) || invitationId <= 0 || !revokeInvitation(ctx.db, invitationId, chapterId)) {
        ctx.html(
          layout({
            title: "Chapters",
            nav: TREASURER_NAV,
            active: "/chapters",
            body: chaptersBody(
              ctx.db,
              banner("bad", `<p>That invitation has already been used, already cancelled, or does not belong to this chapter.</p>`),
            ),
          }),
          400,
        );
        return;
      }
      ctx.redirect("/chapters?cancelled=1");
    },
  },
  ...[false, true].map((statusOnly): Route => ({
    method: 'GET', path: `/chapters/:id/invitations/:invitationId${statusOnly ? '/status' : ''}`, access: 'treasurer',
    handle(ctx) {
      const id = ctx.params['invitationId'] ?? '';
      const invitation = /^\d+$/.test(id) ? ctx.db.prepare(`SELECT id, email, token FROM chapter_invitations WHERE id=? AND chapter_id=?`).get(Number(id), ctx.params['id'] ?? '') as { id: number; email: string; token: string } | undefined : undefined;
      ctx.res.setHeader('cache-control', 'no-store');
      if (!invitation) { ctx.text('Invitation not found', 404); return; }
      const state = invitationState(ctx.db, invitation.id);
      if (statusOnly) { ctx.res.setHeader('content-type', 'application/json; charset=utf-8'); ctx.res.end(JSON.stringify(state)); return; }
      const statusUrl = `/chapters/${encodeURIComponent(ctx.params['id'] ?? '')}/invitations/${invitation.id}/status`;
      ctx.html(layout({ title: 'Leader invited', nav: TREASURER_NAV, active: '/chapters', body: `
        <section class="banner ok" data-invitation-status="${esc(statusUrl)}" data-terminal="${state.terminal}">
          <h2 data-delivery-title>${esc(state.title)}</h2>
          <p>Invitation for <strong>${esc(invitation.email)}</strong></p>
          <p data-delivery-message aria-live="polite">${esc(state.message)}</p>
        </section>
        <p><a class="button" href="/chapters">Back to chapters</a></p>
        <details><summary>Share the invitation link instead</summary><div class="share-copy">
          <input id="invitation-link" readonly aria-label="Invitation link" value="${esc((process.env['RAISE_PUBLIC_URL'] ?? '').replace(/\/$/, '') + '/invite/' + invitation.token)}">
          <button type="button" data-copy-link="invitation-link">Copy link</button></div><span id="invitation-link-status" aria-live="polite"></span></details>
        <script type="module" src="/assets/share-links.js"></script><script type="module" src="/assets/invitation-status.js?v=1"></script>` }));
    },
  })),
  {
    method: "POST",
    path: "/chapters/:id/invite",
    access: "treasurer",
    async handle(ctx) {
      const chapterId = ctx.params["id"] ?? "";
      const form=await ctx.form();

      const existing = ctx.db.prepare(`SELECT id FROM chapters WHERE id = ?`).get(chapterId) as
        | { id: string }
        | undefined;

      if (existing === undefined) {
        ctx.html(
          layout({
            title: "Chapters",
            nav: TREASURER_NAV,
            active: "/chapters",
            body: chaptersBody(ctx.db, banner("bad", `<p>Unknown chapter.</p>`)),
          }),
          404,
        );
        return;
      }

      try {
        const publicUrl=process.env["RAISE_PUBLIC_URL"];
        const invitation=createInvitation(ctx.db,{email:form["email"]??"",chapterId,invitedBy:ctx.actor??"",...(publicUrl!==undefined?{publicUrl}:{})});
        await dispatchPending(ctx.db, undefined, 1, nowIso(), invitation.id);
        ctx.redirect(`/chapters/${encodeURIComponent(chapterId)}/invitations/${invitation.id}`);
      } catch(error) {
        ctx.html(layout({title:"Chapters",nav:TREASURER_NAV,active:"/chapters",body:chaptersBody(ctx.db,banner("bad",`<p>${esc(error instanceof Error?error.message:String(error))}</p>`))}),400);
      }
    },
  },
];

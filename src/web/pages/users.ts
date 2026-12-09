import type { Db } from "../../db/index.ts";
import { formatUkDateTime } from "../../core/dates.ts";
import type { Route } from "../server.ts";
import { banner, esc, layout, table, TREASURER_NAV } from "../html.ts";
import { listUsers, setUserActive, setUserRole, upsertUser, type UserRole } from "../../domain/users.ts";

/**
 * The sign-in allowlist, managed by hand. Adding someone here does not send
 * them anything — they still have to sign in with that exact Google account
 * before anything happens. Recovery sessions do not create allowlist roles.
 *
 * Deactivating or demoting the last active treasurer is refused by
 * src/domain/users.ts, not by this page — the error message it throws is
 * shown here rather than re-derived, so there is exactly one place that
 * knows the lockout rule.
 */

const ROLES: readonly UserRole[] = ["treasurer", "president", "director", "viewer"];

function isRole(value: string): value is UserRole {
  return (ROLES as readonly string[]).includes(value);
}

function roleForm(id: number, role: UserRole): string {
  const options = ROLES.map(
    (candidate) => `<option value="${candidate}"${candidate === role ? " selected" : ""}>${candidate}</option>`,
  ).join("");
  return `
    <form method="post" action="/users/${id}/role">
      <select name="role" aria-label="Role">${options}</select>
      <button type="submit" class="secondary">Update</button>
    </form>
  `;
}

function activeForm(id: number, active: boolean): string {
  return `
    <form method="post" action="/users/${id}/active">
      <input type="hidden" name="active" value="${active ? "0" : "1"}">
      <button type="submit" class="secondary">${active ? "Deactivate" : "Activate"}</button>
    </form>
  `;
}

function usersBody(db: Db, notice?: string): string {
  const users = listUsers(db);

  const rows = users.map((user) => [
    esc(user.email),
    esc(user.name),
    `<span class="pill ${user.role === "treasurer" ? "ok" : ""}">${esc(user.role)}</span>`,
    `<span class="pill ${user.active ? "ok" : "bad"}">${user.active ? "active" : "inactive"}</span>`,
    user.lastLoginAt === undefined ? `<span class="muted">Never signed in</span>` : esc(formatUkDateTime(user.lastLoginAt)),
    roleForm(user.id, user.role),
    activeForm(user.id, user.active),
  ]);

  return `
    ${notice ?? ""}
    ${table(["Email", "Name", "Role", "Status", "Last login", "Change role", ""], rows)}

    <h2>Add to the allowlist</h2>
    <p class="muted">
      Google sign-in only works for an email already listed here. Adding one does not notify anyone —
      it just lets that Google account in on their next sign-in.
    </p>
    <form method="post" action="/users">
      <label for="email">Email</label>
      <input type="email" id="email" name="email" required>
      <label for="name">Name</label>
      <input type="text" id="name" name="name">
      <label for="role">Role</label>
      <select id="role" name="role">
        ${ROLES.map((role) => `<option value="${role}"${role === "viewer" ? " selected" : ""}>${role}</option>`).join("")}
      </select>
      <p class="muted">Treasurer and President are the current national-officer roles. Director remains only for safe legacy migration; viewer is reserved for future read-only access.</p>
      <div class="actions"><button type="submit">Add</button></div>
    </form>
  `;
}

function render(ctx: { html(markup: string, status?: number): void }, db: Db, notice: string | undefined, status = 200): void {
  ctx.html(
    layout({
      title: "Users",
      nav: TREASURER_NAV,
      active: "/users",
      body: usersBody(db, notice),
    }),
    status,
  );
}

export const usersRoutes: readonly Route[] = [
  {
    method: "GET",
    path: "/users",
    access: "treasurer",
    handle(ctx) {
      render(ctx, ctx.db, undefined);
    },
  },
  {
    method: "POST",
    path: "/users",
    access: "treasurer",
    async handle(ctx) {
      const form = await ctx.form();
      const email = (form["email"] ?? "").trim();
      const name = (form["name"] ?? "").trim();
      const role = form["role"] ?? "";

      if (email === "") {
        render(ctx, ctx.db, banner("bad", `<p>An email address is required.</p>`), 400);
        return;
      }
      if (!isRole(role)) {
        render(ctx, ctx.db, banner("bad", `<p>"${esc(role)}" is not a valid role.</p>`), 400);
        return;
      }

      try {
        upsertUser(ctx.db, { email, role, name });
      } catch (error) {
        render(
          ctx,
          ctx.db,
          banner("bad", `<p>${esc(error instanceof Error ? error.message : String(error))}</p>`),
          400,
        );
        return;
      }

      ctx.redirect("/users");
    },
  },
  {
    method: "POST",
    path: "/users/:id/role",
    access: "treasurer",
    async handle(ctx) {
      const id = Number(ctx.params["id"]);
      if (!Number.isInteger(id)) {
        render(ctx, ctx.db, banner("bad", `<p>Unknown user.</p>`), 404);
        return;
      }

      const form = await ctx.form();
      const role = form["role"] ?? "";
      if (!isRole(role)) {
        render(ctx, ctx.db, banner("bad", `<p>"${esc(role)}" is not a valid role.</p>`), 400);
        return;
      }

      try {
        setUserRole(ctx.db, id, role);
      } catch (error) {
        render(
          ctx,
          ctx.db,
          banner("bad", `<p>${esc(error instanceof Error ? error.message : String(error))}</p>`),
          400,
        );
        return;
      }

      ctx.redirect("/users");
    },
  },
  {
    method: "POST",
    path: "/users/:id/active",
    access: "treasurer",
    async handle(ctx) {
      const id = Number(ctx.params["id"]);
      if (!Number.isInteger(id)) {
        render(ctx, ctx.db, banner("bad", `<p>Unknown user.</p>`), 404);
        return;
      }

      const form = await ctx.form();
      const active = form["active"] === "1";

      try {
        setUserActive(ctx.db, id, active);
      } catch (error) {
        render(
          ctx,
          ctx.db,
          banner("bad", `<p>${esc(error instanceof Error ? error.message : String(error))}</p>`),
          400,
        );
        return;
      }

      ctx.redirect("/users");
    },
  },
];

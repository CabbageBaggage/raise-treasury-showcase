import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openMemoryDb } from "../src/db/index.ts";
import { upsertUser } from "../src/domain/users.ts";
import { contextualBrand } from "../src/web/branding.ts";
import { brandForChapter, layout, TREASURER_NAV } from "../src/web/html.ts";
import { brandForNext, safeNext } from "../src/web/pages/auth.ts";
import { helpRoutes } from "../src/web/pages/help.ts";
import { legalRoutes } from "../src/web/pages/legal.ts";
import { trainingRoutes } from "../src/web/pages/training.ts";
import type { Ctx, Route, SessionIdentity } from "../src/web/server.ts";

function context(db: ReturnType<typeof openMemoryDb>, identity: SessionIdentity | undefined, chapter = ""): Ctx {
  return { db, identity, query: new URLSearchParams(chapter === "" ? "" : { chapter }) } as unknown as Ctx;
}

async function renderPublicGet(
  routes: readonly Route[],
  path: string,
  db: ReturnType<typeof openMemoryDb>,
  identity: SessionIdentity | undefined,
  chapter = "",
): Promise<string> {
  const route = routes.find((candidate) => candidate.method === "GET" && candidate.path === path);
  assert.notEqual(route, undefined);
  let markup = "";
  const ctx = {
    db,
    identity,
    role: identity?.role,
    query: new URLSearchParams(chapter === "" ? "" : { chapter }),
    req: { headers: { host: "treasury.example.org", "x-forwarded-proto": "https" } },
    html(value: string) { markup = value; },
  } as unknown as Ctx;
  await route!.handle(ctx);
  return markup;
}

describe("contextual branding", () => {
  it("maps only trusted canonical chapter ids to special brands", () => {
    assert.equal(brandForChapter("cambridge"), "mwa");
    assert.equal(brandForChapter("national"), "dual");
    assert.equal(brandForChapter("durham"), "raise");
    assert.equal(brandForChapter("new-chapter"), "raise");
    assert.equal(brandForChapter("someone@mwa.example"), "raise");
  });

  it("uses a dual national sign-in while preserving chapter sign-in context", () => {
    const db = openMemoryDb();
    assert.equal(brandForNext(db, "/"), "dual");
    assert.equal(brandForNext(db, "/spending"), "dual");
    assert.equal(brandForNext(db, "/chapter/cambridge"), "mwa");
    assert.equal(brandForNext(db, "/chapter/durham"), "raise");
    assert.equal(brandForNext(db, "/training?chapter=cambridge"), "mwa");
    assert.equal(brandForNext(db, "/training"), "raise");
    assert.equal(brandForNext(db, "/invite/not-a-real-token"), "raise");
    db.close();
  });

  it("never lets a crafted post-login destination leave the site", () => {
    assert.equal(safeNext("/chapter/cambridge?tab=activity"), "/chapter/cambridge?tab=activity");
    assert.equal(safeNext("https://evil.example/path"), "/");
    assert.equal(safeNext("//evil.example/path"), "/");
    assert.equal(safeNext("/\\evil.example/path"), "/");
    assert.equal(safeNext("/%5cevil.example/path"), "/");
    assert.equal(safeNext("/%2f%2fevil.example/path"), "/");
  });

  it("renders Raise with the neutral mark and no Treasury wording", () => {
    const page = layout({ title: "Overview", body: "", brand: "raise" });
    assert.match(page, /class="chapter-mode |class="brand-raise"/);
    assert.match(page, /src="\/assets\/neutral-logo\.png"/);
    assert.doesNotMatch(page, /src="\/assets\/mwa-logo\.png"/);
    assert.doesNotMatch(page, /src="\/assets\/raise-logo\.png"/);
    assert.match(page, /<strong>Raise<\/strong><small>A Celebration of Giving<\/small>/);
    assert.match(page, /<title>Overview — Raise<\/title>/);
    assert.doesNotMatch(page, /Raise Treasury/);
  });

  it("renders MWA with the neutral mark and its exact slogan", () => {
    const page = layout({ title: "Submit", body: "", brand: "mwa", chapterMode: true, chapterName: "Cambridge" });
    assert.match(page, /class="chapter-mode brand-mwa"/);
    assert.match(page, /src="\/assets\/neutral-logo\.png"/);
    assert.doesNotMatch(page, /src="\/assets\/mwa-logo\.png"/);
    assert.doesNotMatch(page, /src="\/assets\/raise-logo\.png"/);
    assert.match(page, /<strong>May Week Alternative<\/strong><small>A New Way to Celebrate<\/small>/);
    assert.match(page, /<title>Submit — May Week Alternative<\/title>/);
    assert.match(page, /<span>Current chapter<\/span><strong>Cambridge<\/strong>/);
  });

  it("renders national staff pages with the neutral and MWA marks side by side", () => {
    const page = layout({ title: "Overview", body: "", nav: TREASURER_NAV });
    assert.match(page, /class="brand-dual"/);
    assert.match(page, /src="\/assets\/neutral-logo\.png"/);
    assert.match(page, /src="\/assets\/mwa-logo\.png"/);
    assert.doesNotMatch(page, /src="\/assets\/raise-logo\.png"/);
    // The neutral mark leads and the MWA wordmark sits smaller beside it.
    assert.match(page, /neutral-logo" src="\/assets\/neutral-logo\.png" width="48" height="33"[\s\S]*mwa-logo" src="\/assets\/mwa-logo\.png" width="70" height="20"/);
    assert.match(page, /aria-label="Raise and May Week Alternative"/);
    assert.match(page, /<strong>Raise<\/strong><small>A Celebration of Giving<\/small>/);
    assert.match(page, /<title>Overview — Raise<\/title>/);
  });

  it("keeps the sign-out action as text on narrow screens", () => {
    const page = layout({ title: "Overview", body: "", nav: TREASURER_NAV });
    assert.match(page, /<button type="submit" class="link-button account-link">Sign out<\/button>/);
    assert.doesNotMatch(page, /\.account-link::after/);
    assert.doesNotMatch(page, /\.account-link\s*\{[^}]*font-size:\s*0/);
  });

  it("keeps signed-in national staff dual branded on public training, help and privacy pages", async () => {
    const db = openMemoryDb();
    const staff: SessionIdentity = { role: "treasurer", userId: undefined, email: "", name: "", authMethod: "password" };
    for (const [routes, path] of [
      [trainingRoutes, "/training"],
      [helpRoutes, "/help"],
      [legalRoutes, "/privacy"],
    ] as const) {
      const page = await renderPublicGet(routes, path, db, staff);
      assert.match(page, /class="brand-dual"/, path);
      assert.match(page, /src="\/assets\/neutral-logo\.png"/, path);
      assert.match(page, /src="\/assets\/mwa-logo\.png"/, path);
    }
    db.close();
  });

  it("lets staff identity override filters and never treats a foreign query as chapter access", () => {
    const db = openMemoryDb();
    db.prepare("INSERT INTO chapters (id,name,aliases,status,is_national,notes) VALUES ('cambridge','Cambridge','','active',0,''),('durham','Durham','','active',0,'')").run();
    const userId = upsertUser(db, { email: "leader@example.org", name: "Leader", role: "viewer" });
    db.prepare("INSERT INTO chapter_memberships (user_id,chapter_id,invited_by,created_at,activated_at,expires_at) VALUES (?,?,?,?,?,?)").run(userId, "durham", "test", "2026-08-14T00:00:00.000Z", "2026-08-14T00:00:00.000Z", "2099-08-01T00:00:00.000Z");
    db.prepare("INSERT INTO chapter_memberships (user_id,chapter_id,invited_by,created_at,revoked_at) VALUES (?,?,?,?,?)").run(userId, "cambridge", "test", "2026-08-14T00:00:00.000Z", "2026-08-14T00:00:00.000Z");
    const staff: SessionIdentity = { role: "treasurer", userId: undefined, email: "", name: "", authMethod: "password" };
    const leader: SessionIdentity = { role: "chapter_leader", userId, email: "leader@example.org", name: "Leader", authMethod: "google" };

    assert.equal(contextualBrand(context(db, staff, "cambridge")), "dual");
    assert.equal(contextualBrand(context(db, staff), "cambridge"), "dual", "staff training remains dual branded even with a Cambridge selection");
    assert.equal(contextualBrand(context(db, undefined, "cambridge")), "mwa");
    assert.equal(contextualBrand(context(db, undefined), "cambridge"), "mwa");
    assert.equal(contextualBrand(context(db, undefined), "durham"), "raise");
    assert.equal(contextualBrand(context(db, undefined, "unknown")), "raise");
    assert.equal(contextualBrand(context(db, undefined), "unknown"), "raise");
    assert.equal(contextualBrand(context(db, leader)), "raise", "a revoked Cambridge membership must not override active Durham");
    assert.equal(contextualBrand(context(db, leader, "durham")), "raise");
    assert.equal(contextualBrand(context(db, leader, "cambridge")), "raise");
    db.close();
  });

  it("ignores an invited membership when choosing a leader's default brand", () => {
    const db = openMemoryDb();
    db.prepare("INSERT INTO chapters (id,name,aliases,status,is_national,notes) VALUES ('cambridge','Cambridge','','active',0,''),('durham','Durham','','active',0,'')").run();
    const userId = upsertUser(db, { email: "multi@example.org", name: "Multi", role: "viewer" });
    db.prepare("INSERT INTO chapter_memberships (user_id,chapter_id,invited_by,created_at) VALUES (?,?,?,?)").run(userId, "cambridge", "test", "2026-08-14T00:00:00.000Z");
    db.prepare("INSERT INTO chapter_memberships (user_id,chapter_id,invited_by,created_at,activated_at,expires_at) VALUES (?,?,?,?,?,?)").run(userId, "durham", "test", "2026-08-14T00:00:00.000Z", "2026-08-14T00:00:00.000Z", "2099-08-01T00:00:00.000Z");
    const leader: SessionIdentity = { role: "chapter_leader", userId, email: "multi@example.org", name: "Multi", authMethod: "google" };
    assert.equal(contextualBrand(context(db, leader)), "raise");
    assert.equal(contextualBrand(context(db, leader, "cambridge")), "mwa", "an explicitly selected invited Cambridge membership keeps its training context");
    db.close();
  });
});

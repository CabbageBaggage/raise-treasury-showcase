import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { IncomingMessage } from "node:http";
import { openMemoryDb } from "../src/db/index.ts";
import { upsertUser } from "../src/domain/users.ts";
import { helpRoutes, publicBaseUrl } from "../src/web/pages/help.ts";
import type { Ctx, SessionIdentity } from "../src/web/server.ts";

function context(headers: Record<string, string>) {
  return { req: { headers } as unknown as IncomingMessage };
}

describe("Help & useful links", () => {
  it("gives chapter leaders one-click actions instead of copy-and-paste fields", async () => {
    const db = openMemoryDb();
    db.prepare("INSERT INTO chapters (id,name,aliases,status,is_national,notes) VALUES ('alumni','Alumni','','active',0,'')").run();
    const userId = upsertUser(db, { email: "alumni@example.org", name: "Alumni leader", role: "viewer" });
    db.prepare("INSERT INTO chapter_memberships (user_id,chapter_id,invited_by,created_at,activated_at,expires_at) VALUES (?,?,?,?,?,?)")
      .run(userId, "alumni", "test", "2026-08-19T00:00:00.000Z", "2026-08-19T00:00:00.000Z", "2099-08-01T00:00:00.000Z");
    const identity: SessionIdentity = { role: "chapter_leader", userId, email: "alumni@example.org", name: "Alumni leader", authMethod: "google" };
    const route = helpRoutes.find((candidate) => candidate.method === "GET" && candidate.path === "/help");
    assert.ok(route !== undefined);
    let page = "";
    await route.handle({
      db,
      identity,
      query: new URLSearchParams({ chapter: "alumni" }),
      req: { headers: { host: "treasury.example.org", "x-forwarded-proto": "https" } },
      html(markup: string) { page = markup; },
    } as unknown as Ctx);

    assert.match(page, /href="https:\/\/treasury\.example\.org\/help\/chapter-finance-guide\?chapter=alumni"[^>]*>Open the guide<\/a>/);
    assert.match(page, /href="https:\/\/treasury\.example\.org\/training\?chapter=alumni"[^>]*>Start training<\/a>/);
    assert.match(page, /href="https:\/\/treasury\.example\.org\/privacy\?chapter=alumni"[^>]*>Read the privacy notice<\/a>/);
    assert.match(page, /href="mailto:treasurer@joinraise\.org"[^>]*>Email the Treasurer<\/a>/);
    assert.equal((page.match(/class="button secondary-link"/g) ?? []).length, 9, "six useful links and three chapter actions must be clickable");
    assert.doesNotMatch(page, /data-copy-link=/, "chapter leaders should not need copy-and-paste controls");
    db.close();
  });

  it("uses the configured public origin instead of an untrusted request host", () => {
    const previous = process.env["RAISE_PUBLIC_URL"];
    process.env["RAISE_PUBLIC_URL"] = "https://treasury.example.org/path/";
    try {
      assert.equal(publicBaseUrl(context({ host: "attacker.example" })), "https://treasury.example.org");
    } finally {
      if (previous === undefined) delete process.env["RAISE_PUBLIC_URL"];
      else process.env["RAISE_PUBLIC_URL"] = previous;
    }
  });

  it("falls back to the forwarded production request origin", () => {
    const previous = process.env["RAISE_PUBLIC_URL"];
    delete process.env["RAISE_PUBLIC_URL"];
    try {
      assert.equal(publicBaseUrl(context({ host: "raise.example.org", "x-forwarded-proto": "https" })), "https://raise.example.org");
    } finally {
      if (previous !== undefined) process.env["RAISE_PUBLIC_URL"] = previous;
    }
  });

  it("refuses to turn an invalid Host header into a copyable link", () => {
    const previous = process.env["RAISE_PUBLIC_URL"];
    delete process.env["RAISE_PUBLIC_URL"];
    try {
      assert.equal(publicBaseUrl(context({ host: "bad.example/<script>" })), "");
    } finally {
      if (previous !== undefined) process.env["RAISE_PUBLIC_URL"] = previous;
    }
  });
});

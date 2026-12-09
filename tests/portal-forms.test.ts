import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { openMemoryDb } from "../src/db/index.ts";
import { upsertPaymentProfile } from "../src/domain/payees.ts";
import { upsertUser } from "../src/domain/users.ts";
import { portalRoutes } from "../src/web/pages/portal.ts";
import type { Ctx, SessionIdentity } from "../src/web/server.ts";

const TEST_KEY = "0123456789abcdef".repeat(4);
const previousPayeeKey = process.env["RAISE_PAYEE_KEY"];

before(() => { process.env["RAISE_PAYEE_KEY"] = TEST_KEY; });
after(() => {
  if (previousPayeeKey === undefined) delete process.env["RAISE_PAYEE_KEY"];
  else process.env["RAISE_PAYEE_KEY"] = previousPayeeKey;
});

function fixture() {
  const db = openMemoryDb();
  db.prepare("INSERT INTO chapters (id,name,aliases,status,is_national,notes) VALUES ('alumni','Alumni','','active',0,'')").run();
  const userId = upsertUser(db, { email: "alumni@example.org", name: "Alumni leader", role: "viewer" });
  db.prepare("INSERT INTO chapter_memberships (user_id,chapter_id,invited_by,created_at,activated_at,expires_at) VALUES (?,?,?,?,?,?)")
    .run(userId, "alumni", "test", "2026-08-19T00:00:00.000Z", "2026-08-19T00:00:00.000Z", "2099-08-01T00:00:00.000Z");
  const identity: SessionIdentity = { role: "chapter_leader", userId, email: "alumni@example.org", name: "Alumni leader", authMethod: "google" };
  return { db, identity, userId };
}

async function render(path: string, data: ReturnType<typeof fixture>): Promise<string> {
  const route = portalRoutes.find((candidate) => candidate.method === "GET" && candidate.path === path);
  assert.ok(route !== undefined);
  let page = "";
  await route.handle({
    db: data.db,
    identity: data.identity,
    params: { chapterId: "alumni" },
    query: new URLSearchParams(),
    html(markup: string) { page = markup; },
  } as unknown as Ctx);
  return page;
}

describe("chapter Submit forms", () => {
  it("sets one clear required-versus-optional rule on the Submit hub", async () => {
    const data = fixture();
    const page = await render("/chapter/:chapterId/submit", data);
    assert.match(page, /all fields are required unless marked optional/i);
    data.db.close();
  });

  it("marks every optional incoming-money field and leaves required fields enforced", async () => {
    const data = fixture();
    const page = await render("/chapter/:chapterId/submit/incoming", data);
    assert.match(page, /All fields are required unless marked optional/);
    assert.match(page, /Expected amount[\s\S]*optional — leave blank if unknown/);
    assert.match(page, /Expected date[\s\S]*\(optional\)/);
    assert.match(page, /Note for the Treasurer[\s\S]*\(optional\)/);
    assert.match(page, /Supporting document[\s\S]*\(optional\)/);
    assert.match(page, /name="payerName" required/);
    assert.match(page, /name="purposeRestriction" required/);
    assert.match(page, /name="paymentReference" required/);
    data.db.close();
  });

  it("marks the question attachment as optional and the two text fields as required", async () => {
    const data = fixture();
    const page = await render("/chapter/:chapterId/submit/question", data);
    assert.match(page, /All fields are required unless marked optional/);
    assert.match(page, /Supporting document[\s\S]*\(optional\)/);
    assert.match(page, /name="subject" required/);
    assert.match(page, /name="body" required/);
    data.db.close();
  });

  it("keeps receipt guidance inline and distinguishes the optional supporting link", async () => {
    const data = fixture();
    upsertPaymentProfile(data.db, {
      ownerUserId: data.userId,
      chapterId: "alumni",
      email: data.identity.email,
      details: { accountName: "Alumni leader", sortCode: "12-34-56", accountNumber: "12345678" },
    });
    const page = await render("/chapter/:chapterId/submit/expense", data);
    assert.match(page, /All fields are required unless marked optional/);
    assert.match(page, /<summary>What counts as a receipt\?<\/summary>/);
    assert.match(page, /shop or online receipt, or a paid invoice/);
    assert.match(page, /shop or supplier;[\s\S]*what was bought;[\s\S]*purchase date;[\s\S]*total paid and currency/);
    assert.match(page, /Add another supporting link \(optional\)/);
    assert.match(page, /HTTPS link[\s\S]*\(optional\)/);
    assert.match(page, /name="amountPounds"[^>]*required/);
    assert.match(page, /name="purpose"[^>]*required/);
    assert.match(page, /name="receiptFile"[^>]*required/);
    assert.doesNotMatch(page, /name="receiptUrl"[^>]*required/);
    data.db.close();
  });
});

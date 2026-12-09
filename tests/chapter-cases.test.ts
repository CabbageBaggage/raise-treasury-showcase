import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openMemoryDb } from "../src/db/index.ts";
import { listChapterCases, submitChapterCase, updateChapterCaseStatus } from "../src/domain/chapter-cases.ts";
import { upsertUser } from "../src/domain/users.ts";

describe("chapter submissions", () => {
  it("records an incoming-payment notice without posting the ledger", () => {
    const db = openMemoryDb();
    db.prepare("INSERT INTO chapters (id, name, aliases, status, is_national, notes) VALUES ('durham', 'Durham', '', 'active', 0, '')").run();
    const userId = upsertUser(db, { email: "leader@example.org", name: "Leader", role: "viewer" });
    const before = (db.prepare("SELECT COUNT(*) AS count FROM ledger_entries").get() as { count: number }).count;
    const submitted = submitChapterCase(db, {
      chapterId: "durham",
      userId,
      kind: "incoming_payment",
      payerName: "Example Sponsor",
      expectedAmountPence: 125_00,
      expectedDate: "2026-09-01",
      purposeRestriction: "Durham programme",
    });
    const after = (db.prepare("SELECT COUNT(*) AS count FROM ledger_entries").get() as { count: number }).count;
    assert.equal(after, before);
    assert.match(submitted.ref, /^IN-\d{4}-001$/);
    assert.equal(submitted.status, "sent");
    updateChapterCaseStatus(db, submitted.id, "waiting_for_payment", "Treasurer", "Reference checked");
    assert.equal(listChapterCases(db, { chapterId: "durham" })[0]?.status, "waiting_for_payment");
    db.close();
  });

  it("keeps chapter activity queries scoped to one chapter", () => {
    const db = openMemoryDb();
    db.exec(`
      INSERT INTO chapters (id, name, aliases, status, is_national, notes) VALUES ('durham', 'Durham', '', 'active', 0, '');
      INSERT INTO chapters (id, name, aliases, status, is_national, notes) VALUES ('york', 'York', '', 'active', 0, '');
    `);
    const userId = upsertUser(db, { email: "leader@example.org", name: "Leader", role: "viewer" });
    submitChapterCase(db, { chapterId: "durham", userId, kind: "question", body: "Durham question" });
    submitChapterCase(db, { chapterId: "york", userId, kind: "question", body: "York question" });
    assert.deepEqual(listChapterCases(db, { chapterId: "durham" }).map((item) => item.body), ["Durham question"]);
    db.close();
  });
});

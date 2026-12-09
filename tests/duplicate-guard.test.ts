import assert from "node:assert/strict";
import test from "node:test";
import { openMemoryDb } from "../src/db/index.ts";
import { CHAPTERS } from "../src/domain/chapters.ts";
import { seedSettings } from "../src/domain/settings.ts";
import { submitRequest } from "../src/domain/requests.ts";

/**
 * The repeated-claim regression.
 *
 * The scenario: the same person claims the same amount twice, weeks apart,
 * through a form with no request id and no link to any ledger. Without a guard
 * both claims could be paid.
 *
 * A claim arriving through the chapter portal has no payee record yet and no
 * receipt file hash — the requester types their name and pastes a link. So a
 * guard that only matches on payee id or receipt hash is silent in exactly the
 * case it exists for. These tests pin the requester-identity match.
 */

function freshDb() {
  const db = openMemoryDb();
  for (const chapter of CHAPTERS) {
    db.prepare(
      "INSERT INTO chapters (id, name, aliases, status, is_national, notes) VALUES (?, ?, '', ?, ?, '')",
    ).run(chapter.id, chapter.name, chapter.status, chapter.isNational === true ? 1 : 0);
  }
  seedSettings(db);
  return db;
}

const CLAIM = {
  chapterId: "cambridge",
  requesterName: "Fictional Student",
  requesterEmail: "student@example.com",
  amountPence: 6_840,
  purpose: "Printing for the launch event",
};

test("a portal claim repeated inside the window is flagged, with no payee and no receipt hash", () => {
  const db = freshDb();

  const first = submitRequest(db, { ...CLAIM, submittedAt: "2025-10-20T10:00:00.000Z" });
  assert.equal(first.duplicateWarnings.length, 0, "the first claim is not a duplicate of anything");

  // 46 days later — the gap between the two £68.40 payments in the sample books.
  const second = submitRequest(db, { ...CLAIM, submittedAt: "2025-12-05T10:00:00.000Z" });
  assert.equal(second.duplicateWarnings.length, 1);
  assert.equal(second.duplicateWarnings[0]?.ref, first.ref);
  assert.match(second.duplicateWarnings[0]?.reason ?? "", /same requester and amount/i);
});

test("the same claim outside the window is not flagged", () => {
  const db = freshDb();
  submitRequest(db, { ...CLAIM, submittedAt: "2025-10-20T10:00:00.000Z" });
  const later = submitRequest(db, { ...CLAIM, submittedAt: "2026-03-01T10:00:00.000Z" });
  assert.equal(later.duplicateWarnings.length, 0);
});

test("the window comes from the setting, not a constant", () => {
  const db = freshDb();
  db.prepare("UPDATE settings SET value = '10' WHERE key = 'duplicate_guard.window_days'").run();

  submitRequest(db, { ...CLAIM, submittedAt: "2025-10-20T10:00:00.000Z" });
  const second = submitRequest(db, { ...CLAIM, submittedAt: "2025-12-05T10:00:00.000Z" });
  assert.equal(second.duplicateWarnings.length, 0, "46 days apart is outside a 10-day window");
});

test("matching is on the requester, not the exact spelling of their name", () => {
  const db = freshDb();
  submitRequest(db, { ...CLAIM, submittedAt: "2026-01-05T10:00:00.000Z" });

  const restyled = submitRequest(db, {
    ...CLAIM,
    requesterName: "  fictional  student ",
    requesterEmail: "  STUDENT@example.com ",
    submittedAt: "2026-01-19T10:00:00.000Z",
  });
  assert.equal(restyled.duplicateWarnings.length, 1);
});

test("a different person claiming the same amount is not flagged", () => {
  const db = freshDb();
  submitRequest(db, { ...CLAIM, submittedAt: "2026-01-05T10:00:00.000Z" });

  const other = submitRequest(db, {
    ...CLAIM,
    requesterName: "Another Student",
    requesterEmail: "another@example.com",
    submittedAt: "2026-01-19T10:00:00.000Z",
  });
  assert.equal(other.duplicateWarnings.length, 0);
});

test("a different amount from the same person is not flagged", () => {
  const db = freshDb();
  submitRequest(db, { ...CLAIM, submittedAt: "2026-01-05T10:00:00.000Z" });
  const other = submitRequest(db, { ...CLAIM, amountPence: 1_325, submittedAt: "2026-01-19T10:00:00.000Z" });
  assert.equal(other.duplicateWarnings.length, 0);
});

test("a withdrawn or rejected claim does not trigger warnings on a resubmission", () => {
  const db = freshDb();
  const first = submitRequest(db, { ...CLAIM, submittedAt: "2026-01-05T10:00:00.000Z" });
  db.prepare("UPDATE payment_requests SET status = 'cancelled' WHERE id = ?").run(first.id);

  const resubmitted = submitRequest(db, { ...CLAIM, submittedAt: "2026-01-19T10:00:00.000Z" });
  assert.equal(resubmitted.duplicateWarnings.length, 0, "resubmitting after withdrawing is legitimate");
});

test("matching falls back to the name when no email was given", () => {
  const db = freshDb();
  const nameOnly = { chapterId: "durham", requesterName: "No Email Student", amountPence: 2_265, purpose: "Snacks" };

  submitRequest(db, { ...nameOnly, submittedAt: "2026-02-01T10:00:00.000Z" });
  const second = submitRequest(db, { ...nameOnly, submittedAt: "2026-02-15T10:00:00.000Z" });
  assert.equal(second.duplicateWarnings.length, 1);
});

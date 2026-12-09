import assert from "node:assert/strict";
import test from "node:test";
import { backupDue, calendarDayDue, intervalDue, type OperationState } from "../src/ops/scheduler.ts";

test("interval scheduling runs immediately, then only after the persisted interval", () => {
  const now = Date.parse("2026-08-11T12:00:00.000Z");
  assert.equal(intervalDue(undefined, 86_400_000, now), true);
  assert.equal(intervalDue("2026-08-11T11:59:00.000Z", 86_400_000, now), false);
  assert.equal(intervalDue("2026-08-10T11:59:59.000Z", 86_400_000, now), true);
});

test("daily scheduling survives restarts without duplicating the same calendar day", () => {
  assert.equal(calendarDayDue(undefined, "2026-08-11"), true);
  assert.equal(calendarDayDue("2026-08-11T00:01:00.000Z", "2026-08-11"), false);
  assert.equal(calendarDayDue("2026-08-10T23:59:00.000Z", "2026-08-11"), true);
});

test("unsuccessful backup attempts wait an hour without changing the normal backup interval", () => {
  const hour = 3_600_000;
  const now = Date.parse("2026-08-11T12:00:00.000Z");
  const state: OperationState = {
    operation: "backup",
    lastStartedAt: new Date(now).toISOString(),
    lastSucceededAt: undefined,
    lastErrorAt: new Date(now).toISOString(),
    lastError: "Upload failed",
  };
  assert.equal(backupDue(undefined, 24 * hour, now), true);
  assert.equal(backupDue(state, 24 * hour, now + 60_000), false);
  assert.equal(backupDue(state, 24 * hour, now + hour), true);
  const succeeded = { ...state, lastSucceededAt: state.lastStartedAt, lastError: "" };
  assert.equal(backupDue(succeeded, 24 * hour, now + hour), false);
  assert.equal(backupDue(succeeded, 24 * hour, now + 24 * hour), true);
  assert.equal(backupDue(succeeded, 60_000, now + 60_000), true);
});

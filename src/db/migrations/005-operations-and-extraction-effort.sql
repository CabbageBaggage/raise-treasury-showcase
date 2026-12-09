-- Schema version 5.
--
-- Persist the model effort used for every receipt decision and the last-known
-- state of the in-process operations loop. Persisting scheduler state makes a
-- restart safe: a deploy cannot accidentally send the daily SLA digest twice
-- or postpone backups forever.

ALTER TABLE receipts ADD COLUMN extraction_reasoning_effort TEXT NOT NULL DEFAULT '';
ALTER TABLE receipt_extraction_events ADD COLUMN reasoning_effort TEXT NOT NULL DEFAULT '';

CREATE TABLE operations_state (
  operation         TEXT PRIMARY KEY,
  last_started_at   TEXT,
  last_succeeded_at TEXT,
  last_error_at     TEXT,
  last_error        TEXT NOT NULL DEFAULT ''
);

PRAGMA user_version = 5;

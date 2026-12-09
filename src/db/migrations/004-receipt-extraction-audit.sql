-- Schema version 4.
--
-- Makes receipt extraction auditable and fail-closed. The current result stays
-- on the receipt for fast rendering; every attempt is also append-only so a
-- prompt/model change can never erase what happened previously.

ALTER TABLE receipts ADD COLUMN extraction_prompt_version TEXT NOT NULL DEFAULT '';
ALTER TABLE receipts ADD COLUMN extraction_validation_json TEXT NOT NULL DEFAULT '';
ALTER TABLE receipts ADD COLUMN extraction_decision TEXT NOT NULL DEFAULT 'manual_review'
  CHECK (extraction_decision IN ('manual_review', 'eligible', 'auto_accepted'));

CREATE TABLE receipt_extraction_events (
  id              INTEGER PRIMARY KEY,
  receipt_id      INTEGER NOT NULL REFERENCES receipts(id),
  attempted_at    TEXT NOT NULL,
  model           TEXT NOT NULL DEFAULT '',
  prompt_version  TEXT NOT NULL DEFAULT '',
  result_json     TEXT NOT NULL DEFAULT '',
  validation_json TEXT NOT NULL DEFAULT '',
  decision        TEXT NOT NULL CHECK (decision IN ('manual_review', 'eligible', 'auto_accepted', 'failed', 'unsupported')),
  error           TEXT NOT NULL DEFAULT ''
);
CREATE INDEX receipt_extraction_events_by_receipt
  ON receipt_extraction_events (receipt_id, attempted_at DESC, id DESC);

PRAGMA user_version = 4;

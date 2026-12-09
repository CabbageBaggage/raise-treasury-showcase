-- Schema version 2.
--
-- Adds the four things the first cut left out: real sign-in, receipt files,
-- the training gate on the request form, and the annual budget.

-- ------------------------------------------------------------------- users --
-- Google sign-in, with our own allowlist. Google proves who someone is, but
-- authorisation is decided here; no external platform's API is in the path of
-- signing in to the books.
CREATE TABLE users (
  id            INTEGER PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL DEFAULT '',
  role          TEXT NOT NULL CHECK (role IN ('treasurer', 'director', 'viewer')),
  google_sub    TEXT UNIQUE,
  active        INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  notes         TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL,
  last_login_at TEXT
);

-- ---------------------------------------------------------------- receipts --
-- Files live on disk, addressed by their own SHA-256, so the same receipt
-- uploaded twice is one file — and that hash is what the duplicate guard
-- matches on. A claim resubmitted with the same receipt file is the commonest
-- way a reimbursement gets duplicated.
CREATE TABLE receipts (
  id                 INTEGER PRIMARY KEY,
  sha256             TEXT NOT NULL UNIQUE,
  original_filename  TEXT NOT NULL,
  media_type         TEXT NOT NULL,
  size_bytes         INTEGER NOT NULL,
  stored_path        TEXT NOT NULL,
  uploaded_at        TEXT NOT NULL,
  uploaded_by        TEXT NOT NULL DEFAULT '',
  request_id         INTEGER REFERENCES payment_requests(id),

  -- What the extractor read off the receipt. Always shown to the human for
  -- confirmation; never written straight into a payment request.
  extraction_status  TEXT NOT NULL DEFAULT 'not_attempted'
                       CHECK (extraction_status IN ('not_attempted', 'ok', 'failed', 'unsupported')),
  extraction_model   TEXT NOT NULL DEFAULT '',
  extracted_at       TEXT,
  extracted_json     TEXT NOT NULL DEFAULT '',
  extraction_error   TEXT NOT NULL DEFAULT ''
);
CREATE INDEX receipts_by_request ON receipts (request_id);

-- ------------------------------------------------------- training register --
-- Nobody submits a claim without current expense training. Completions run to
-- the financial year end (31 July), matching the academic year the form asks
-- for, so the whole charity re-certifies on the same date the books roll over.
CREATE TABLE training_completions (
  id            INTEGER PRIMARY KEY,
  email         TEXT NOT NULL,
  name          TEXT NOT NULL DEFAULT '',
  chapter_id    TEXT REFERENCES chapters(id),
  academic_year TEXT NOT NULL,
  completed_on  TEXT NOT NULL,
  expires_on    TEXT NOT NULL,
  source        TEXT NOT NULL CHECK (source IN ('in_app', 'google_form_import', 'treasurer_override')),
  score         TEXT NOT NULL DEFAULT '',
  notes         TEXT NOT NULL DEFAULT '',
  recorded_at   TEXT NOT NULL
);
CREATE UNIQUE INDEX training_by_person_year ON training_completions (email, academic_year);
CREATE INDEX training_by_expiry ON training_completions (expires_on);

-- Every attempt, passed or not, so a chapter can see who has tried.
CREATE TABLE training_attempts (
  id            INTEGER PRIMARY KEY,
  email         TEXT NOT NULL,
  chapter_id    TEXT REFERENCES chapters(id),
  academic_year TEXT NOT NULL,
  attempted_at  TEXT NOT NULL,
  correct       INTEGER NOT NULL,
  total         INTEGER NOT NULL,
  passed        INTEGER NOT NULL CHECK (passed IN (0, 1)),
  answers_json  TEXT NOT NULL DEFAULT ''
);

-- ----------------------------------------------------------------- budget --
CREATE TABLE budgets (
  id             INTEGER PRIMARY KEY,
  financial_year TEXT NOT NULL UNIQUE,
  status         TEXT NOT NULL CHECK (status IN ('draft', 'approved', 'closed')),
  approved_by    TEXT NOT NULL DEFAULT '',
  approved_on    TEXT,
  notes          TEXT NOT NULL DEFAULT '',
  created_at     TEXT NOT NULL
);

CREATE TABLE budget_lines (
  id           INTEGER PRIMARY KEY,
  budget_id    INTEGER NOT NULL REFERENCES budgets(id),
  chapter_id   TEXT REFERENCES chapters(id),
  category     TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('income', 'cost', 'allocation', 'carry_forward')),
  amount_pence INTEGER NOT NULL,
  description  TEXT NOT NULL DEFAULT ''
);
CREATE INDEX budget_lines_by_budget ON budget_lines (budget_id);

-- ---------------------------------------------------------- notifications --
-- An outbox, not a send-and-forget call. A row is written inside the same
-- transaction as the state change that caused it, so a mail outage can never
-- lose the fact that the Director was asked to approve something.
CREATE TABLE notifications (
  id           INTEGER PRIMARY KEY,
  kind         TEXT NOT NULL,
  to_email     TEXT NOT NULL,
  subject      TEXT NOT NULL,
  body         TEXT NOT NULL,
  request_id   INTEGER REFERENCES payment_requests(id),
  created_at   TEXT NOT NULL,
  sent_at      TEXT,
  attempts     INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT NOT NULL DEFAULT ''
);
CREATE INDEX notifications_unsent ON notifications (sent_at) WHERE sent_at IS NULL;

-- Link a request to the receipt file and the training that authorised it.
ALTER TABLE payment_requests ADD COLUMN receipt_id INTEGER REFERENCES receipts(id);
ALTER TABLE payment_requests ADD COLUMN training_completion_id INTEGER REFERENCES training_completions(id);

PRAGMA user_version = 2;

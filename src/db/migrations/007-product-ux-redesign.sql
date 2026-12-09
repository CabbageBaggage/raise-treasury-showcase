-- Schema version 7: authenticated annual chapter access, chapter cases,
-- explicit budget-pot attribution, rolling training validity, and receipt derivatives.

CREATE TABLE chapter_invitations (
  id            INTEGER PRIMARY KEY,
  token         TEXT NOT NULL UNIQUE,
  email         TEXT NOT NULL,
  chapter_id    TEXT NOT NULL REFERENCES chapters(id),
  invited_by    TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  expires_at    TEXT NOT NULL,
  accepted_at   TEXT,
  revoked_at    TEXT
);
CREATE INDEX chapter_invitations_email ON chapter_invitations (email, chapter_id);

CREATE TABLE chapter_memberships (
  id                            INTEGER PRIMARY KEY,
  user_id                       INTEGER NOT NULL REFERENCES users(id),
  chapter_id                    TEXT NOT NULL REFERENCES chapters(id),
  invited_by                    TEXT NOT NULL,
  invitation_id                 INTEGER REFERENCES chapter_invitations(id),
  latest_training_completion_id INTEGER REFERENCES training_completions(id),
  activated_at                  TEXT,
  expires_at                    TEXT,
  revoked_at                    TEXT,
  created_at                    TEXT NOT NULL,
  last_signed_in_at             TEXT,
  UNIQUE (user_id, chapter_id)
);
CREATE INDEX chapter_memberships_chapter ON chapter_memberships (chapter_id, expires_at);

-- Authenticated memberships replace bearer links. This release lands after
-- the annual 1 August boundary, so no legacy chapter credential may survive it.
UPDATE chapter_tokens SET revoked = 1 WHERE revoked = 0;

CREATE TABLE chapter_cases (
  id                  INTEGER PRIMARY KEY,
  ref                 TEXT NOT NULL UNIQUE,
  chapter_id          TEXT NOT NULL REFERENCES chapters(id),
  submitted_by_user_id INTEGER REFERENCES users(id),
  kind                TEXT NOT NULL CHECK (kind IN ('incoming_payment', 'question')),
  status              TEXT NOT NULL CHECK (status IN
                        ('sent', 'reviewing', 'waiting_for_payment', 'payment_received',
                         'more_information_needed', 'cancelled', 'in_progress', 'replied', 'closed')),
  subject             TEXT NOT NULL DEFAULT '',
  body                TEXT NOT NULL DEFAULT '',
  payer_name          TEXT NOT NULL DEFAULT '',
  expected_amount_pence INTEGER,
  expected_date       TEXT,
  purpose_restriction TEXT NOT NULL DEFAULT '',
  payment_reference   TEXT NOT NULL DEFAULT '',
  note                TEXT NOT NULL DEFAULT '',
  attachment_receipt_id INTEGER REFERENCES receipts(id),
  bank_transaction_id INTEGER REFERENCES bank_transactions(id),
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);
CREATE INDEX chapter_cases_chapter ON chapter_cases (chapter_id, updated_at);
CREATE INDEX chapter_cases_queue ON chapter_cases (kind, status, updated_at);

CREATE TABLE chapter_case_events (
  id         INTEGER PRIMARY KEY,
  case_id    INTEGER NOT NULL REFERENCES chapter_cases(id),
  at         TEXT NOT NULL,
  actor      TEXT NOT NULL,
  from_status TEXT NOT NULL DEFAULT '',
  to_status  TEXT NOT NULL,
  note       TEXT NOT NULL DEFAULT ''
);

ALTER TABLE ledger_entries ADD COLUMN budget_line_id INTEGER REFERENCES budget_lines(id);
CREATE INDEX ledger_by_budget_line ON ledger_entries (budget_line_id, entry_date);

ALTER TABLE receipts ADD COLUMN original_receipt_id INTEGER REFERENCES receipts(id);
ALTER TABLE receipts ADD COLUMN derivative_receipt_id INTEGER REFERENCES receipts(id);
ALTER TABLE receipts ADD COLUMN conversion_location TEXT NOT NULL DEFAULT '';
ALTER TABLE receipts ADD COLUMN conversion_status TEXT NOT NULL DEFAULT '';
ALTER TABLE receipts ADD COLUMN conversion_error TEXT NOT NULL DEFAULT '';
ALTER TABLE receipts ADD COLUMN derivative_width INTEGER;
ALTER TABLE receipts ADD COLUMN derivative_height INTEGER;

-- Existing evidence keeps its real completion date and receives no arbitrary
-- extension. DATE + 365 days is intentionally rolling rather than year-end.
UPDATE training_completions SET expires_on = date(completed_on, '+365 days');

-- National is a real accounting scope, not a null/unassigned pseudo-scope.
UPDATE budget_lines SET chapter_id = 'national' WHERE chapter_id IS NULL;

-- Backfill only where exactly one pot matches the year, chapter and category.
UPDATE ledger_entries
SET budget_line_id = (
  SELECT MIN(bl.id)
  FROM budget_lines bl
  JOIN budgets b ON b.id = bl.budget_id
  WHERE bl.chapter_id = ledger_entries.chapter_id
    AND bl.category = ledger_entries.category
    AND bl.kind = 'cost'
    AND ledger_entries.entry_date >= substr(b.financial_year, 1, 4) || '-08-01'
    AND ledger_entries.entry_date <= printf('%04d-07-31', CAST(substr(b.financial_year, 1, 4) AS INTEGER) + 1)
  HAVING COUNT(*) = 1
)
WHERE amount_pence < 0;

PRAGMA user_version = 7;

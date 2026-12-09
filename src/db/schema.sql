-- Raise Treasury schema, version 1.
--
-- Rules encoded here rather than in application code, because the database
-- outlives the application and a successor may only ever see this file:
--   * every amount is an INTEGER number of pence, signed;
--   * every date is an ISO 'YYYY-MM-DD' string;
--   * an external ledger entry must point at a bank transaction;
--   * an internal transfer must belong to a transfer group, and every group
--     must net to zero (enforced by the integrity check, not by SQLite);
--   * money designated to another charity must name that charity.
--
-- Payee bank details are NEVER stored in plaintext. The bank import
-- deliberately discards the Co-op's "Additional Info" column, which contains
-- counterparty sort codes and account numbers.

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------- settings --
-- Policy knobs the treasurer can change in the app without a code change.
CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('pence', 'integer', 'text', 'date', 'boolean')),
  label      TEXT NOT NULL,
  help       TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

-- ---------------------------------------------------------------- chapters --
CREATE TABLE chapters (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  aliases     TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL CHECK (status IN ('active', 'dormant', 'closed')),
  is_national INTEGER NOT NULL DEFAULT 0 CHECK (is_national IN (0, 1)),
  started_on  TEXT,
  closed_on   TEXT,
  notes       TEXT NOT NULL DEFAULT '',
  CHECK (status <> 'closed' OR closed_on IS NOT NULL)
);

-- Platform fundraisers map to (chapter, year). The platform has no chapter
-- entity, so this mapping is finance-system reference data.
CREATE TABLE fundraisers (
  id            TEXT PRIMARY KEY,
  chapter_id    TEXT NOT NULL REFERENCES chapters(id),
  year          INTEGER NOT NULL,
  internal_name TEXT NOT NULL DEFAULT '',
  archived      INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1))
);

-- ----------------------------------------------------------------- imports --
CREATE TABLE imports (
  id          INTEGER PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('coop-bank', 'stripe-payments', 'platform-donations')),
  filename    TEXT NOT NULL,
  sha256      TEXT NOT NULL,
  imported_at TEXT NOT NULL,
  row_count   INTEGER NOT NULL,
  notes       TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX imports_by_content ON imports (kind, sha256);

-- The bank is the authority on balances. Every row must end up matched.
CREATE TABLE bank_transactions (
  id            INTEGER PRIMARY KEY,
  import_id     INTEGER NOT NULL REFERENCES imports(id),
  txn_date      TEXT NOT NULL,
  payment_type  TEXT NOT NULL DEFAULT '',
  bank_reference TEXT NOT NULL DEFAULT '',
  counterparty  TEXT NOT NULL DEFAULT '',
  amount_pence  INTEGER NOT NULL,
  dedupe_key    TEXT NOT NULL,
  source_line   INTEGER NOT NULL
);
CREATE UNIQUE INDEX bank_transactions_dedupe ON bank_transactions (dedupe_key);
CREATE INDEX bank_transactions_by_date ON bank_transactions (txn_date);

-- Stripe is the authority on cash movement and fees.
CREATE TABLE stripe_payments (
  id              TEXT PRIMARY KEY,
  import_id       INTEGER NOT NULL REFERENCES imports(id),
  created_at      TEXT NOT NULL,
  amount_pence    INTEGER NOT NULL,
  fee_pence       INTEGER NOT NULL,
  refunded_pence  INTEGER NOT NULL DEFAULT 0,
  status          TEXT NOT NULL,
  payment_id      TEXT NOT NULL DEFAULT '',
  donation_id     TEXT NOT NULL DEFAULT '',
  fundraiser_id   TEXT NOT NULL DEFAULT ''
);
CREATE INDEX stripe_payments_by_fundraiser ON stripe_payments (fundraiser_id);

-- ------------------------------------------------------------------ ledger --
CREATE TABLE ledger_entries (
  id                  INTEGER PRIMARY KEY,
  entry_date          TEXT NOT NULL,
  kind                TEXT NOT NULL CHECK (kind IN ('opening', 'external', 'internal')),
  chapter_id          TEXT NOT NULL REFERENCES chapters(id),
  fund                TEXT NOT NULL CHECK (fund IN ('unrestricted', 'chapter_restricted', 'amf_pass_through', 'designated')),
  designated_to       TEXT,
  amount_pence        INTEGER NOT NULL,
  category            TEXT NOT NULL,
  description         TEXT NOT NULL,
  bank_transaction_id INTEGER REFERENCES bank_transactions(id),
  transfer_group      TEXT,
  source              TEXT NOT NULL,
  needs_review        INTEGER NOT NULL DEFAULT 0 CHECK (needs_review IN (0, 1)),
  review_note         TEXT NOT NULL DEFAULT '',
  created_at          TEXT NOT NULL,

  CHECK ((kind = 'external') = (bank_transaction_id IS NOT NULL)),
  CHECK ((kind = 'internal') = (transfer_group IS NOT NULL)),
  CHECK (fund <> 'designated' OR designated_to IS NOT NULL)
);
CREATE INDEX ledger_by_date ON ledger_entries (entry_date);
CREATE INDEX ledger_by_chapter ON ledger_entries (chapter_id, fund);
CREATE INDEX ledger_by_bank_txn ON ledger_entries (bank_transaction_id);
CREATE INDEX ledger_by_transfer_group ON ledger_entries (transfer_group);

-- In-kind donations over £100 are recorded but never touch cash.
CREATE TABLE memo_entries (
  id          INTEGER PRIMARY KEY,
  entry_date  TEXT NOT NULL,
  chapter_id  TEXT NOT NULL REFERENCES chapters(id),
  amount_pence INTEGER NOT NULL,
  category    TEXT NOT NULL,
  description TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

-- -------------------------------------------------------- payment requests --
CREATE TABLE payees (
  id                    INTEGER PRIMARY KEY,
  name                  TEXT NOT NULL,
  email                 TEXT NOT NULL DEFAULT '',
  chapter_id            TEXT REFERENCES chapters(id),
  -- AES-256-GCM ciphertext, treasurer-only, purged annually. Never exported.
  bank_details_encrypted BLOB,
  bank_details_hint     TEXT NOT NULL DEFAULT '',
  created_at            TEXT NOT NULL,
  purge_after           TEXT
);

CREATE TABLE payment_requests (
  id                   INTEGER PRIMARY KEY,
  ref                  TEXT NOT NULL UNIQUE,
  chapter_id           TEXT NOT NULL REFERENCES chapters(id),
  submitted_at         TEXT NOT NULL,
  requester_name       TEXT NOT NULL,
  requester_email      TEXT NOT NULL DEFAULT '',
  payee_id             INTEGER REFERENCES payees(id),
  amount_pence         INTEGER NOT NULL CHECK (amount_pence > 0),
  purpose              TEXT NOT NULL,
  receipt_url          TEXT NOT NULL DEFAULT '',
  receipt_sha256       TEXT NOT NULL DEFAULT '',
  status               TEXT NOT NULL CHECK (status IN
                         ('submitted', 'under_review', 'approved', 'paid', 'bank_matched', 'rejected', 'cancelled')),
  approved_by          TEXT NOT NULL DEFAULT '',
  approved_at          TEXT,
  director_approved_by TEXT NOT NULL DEFAULT '',
  director_approved_at TEXT,
  rejected_reason      TEXT NOT NULL DEFAULT '',
  paid_on              TEXT,
  paid_reference       TEXT NOT NULL DEFAULT '',
  bank_transaction_id  INTEGER REFERENCES bank_transactions(id),
  notes                TEXT NOT NULL DEFAULT ''
);
CREATE INDEX requests_by_status ON payment_requests (status);
CREATE INDEX requests_by_chapter ON payment_requests (chapter_id);

CREATE TABLE request_events (
  id         INTEGER PRIMARY KEY,
  request_id INTEGER NOT NULL REFERENCES payment_requests(id),
  at         TEXT NOT NULL,
  actor      TEXT NOT NULL,
  from_status TEXT NOT NULL DEFAULT '',
  to_status  TEXT NOT NULL,
  note       TEXT NOT NULL DEFAULT ''
);

-- Chapters get tokenised read-only links, never accounts.
CREATE TABLE chapter_tokens (
  token      TEXT PRIMARY KEY,
  chapter_id TEXT NOT NULL REFERENCES chapters(id),
  issued_at  TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked    INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1))
);

-- Match funding is recognised when the cash arrives, not when the platform
-- allocates it. A matcher who pays AMF directly never touches the bank account.
CREATE TABLE match_receivables (
  id            INTEGER PRIMARY KEY,
  funder        TEXT NOT NULL,
  chapter_id    TEXT NOT NULL REFERENCES chapters(id),
  drive_year    INTEGER NOT NULL,
  expected_pence INTEGER NOT NULL DEFAULT 0,
  received_pence INTEGER NOT NULL DEFAULT 0,
  route         TEXT NOT NULL CHECK (route IN ('direct_to_amf', 'via_raise')),
  status        TEXT NOT NULL CHECK (status IN ('expected', 'received', 'confirmed_direct', 'written_off')),
  notes         TEXT NOT NULL DEFAULT ''
);

-- ------------------------------------------------------------- open items --
-- The unresolved questions carried as data, so they cannot be forgotten.
CREATE TABLE open_items (
  id           INTEGER PRIMARY KEY,
  ref          TEXT NOT NULL UNIQUE,
  title        TEXT NOT NULL,
  detail       TEXT NOT NULL,
  answer       TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL CHECK (status IN ('open', 'answered', 'resolved', 'wont_fix')),
  amount_pence INTEGER,
  updated_at   TEXT NOT NULL
);

PRAGMA user_version = 1;

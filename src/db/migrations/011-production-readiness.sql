-- Schema version 11.
--
-- Production-readiness controls: private payment
-- profiles and immutable request destinations, claimant-visible receipt
-- judgement, national President approval, Resend delivery evidence, scoped
-- access revocation, recoverable chapter closure, and three illustrative
-- ledger treatments on the synthetic sample books. Existing source rows remain visible; corrections are
-- append-only balanced internal entries with explicit review events.

PRAGMA foreign_keys = OFF;
BEGIN;

-- SQLite cannot widen a CHECK constraint in place. Preserve every user id and
-- Google binding while adding President as a named role. Director remains a
-- legacy role so no live roster entry is silently changed by this migration.
CREATE TABLE users_v11 (
  id            INTEGER PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL DEFAULT '',
  role          TEXT NOT NULL CHECK (role IN ('treasurer', 'president', 'director', 'viewer')),
  google_sub    TEXT UNIQUE,
  active        INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  notes         TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL,
  last_login_at TEXT
);
INSERT INTO users_v11 SELECT * FROM users;
DROP TABLE users;
ALTER TABLE users_v11 RENAME TO users;

ALTER TABLE payees ADD COLUMN owner_user_id INTEGER REFERENCES users(id);
ALTER TABLE payees ADD COLUMN updated_at TEXT;
ALTER TABLE payees ADD COLUMN access_removed_at TEXT;
ALTER TABLE payees ADD COLUMN legal_hold INTEGER NOT NULL DEFAULT 0 CHECK (legal_hold IN (0, 1));
ALTER TABLE payees ADD COLUMN legal_hold_reason TEXT NOT NULL DEFAULT '';
UPDATE payees SET updated_at = created_at WHERE updated_at IS NULL;
CREATE UNIQUE INDEX payees_one_profile_per_user ON payees(owner_user_id) WHERE owner_user_id IS NOT NULL;

CREATE TABLE payment_destination_versions (
  id                     INTEGER PRIMARY KEY,
  payee_id               INTEGER NOT NULL REFERENCES payees(id),
  owner_user_id          INTEGER NOT NULL REFERENCES users(id),
  account_name           TEXT NOT NULL,
  bank_details_encrypted BLOB,
  bank_details_hint      TEXT NOT NULL,
  created_at             TEXT NOT NULL,
  purged_at              TEXT,
  legal_hold             INTEGER NOT NULL DEFAULT 0 CHECK (legal_hold IN (0, 1)),
  legal_hold_reason      TEXT NOT NULL DEFAULT ''
);
CREATE INDEX payment_destinations_by_owner ON payment_destination_versions(owner_user_id, created_at DESC);

ALTER TABLE payment_requests ADD COLUMN payment_destination_version_id INTEGER REFERENCES payment_destination_versions(id);
ALTER TABLE payment_requests ADD COLUMN payment_destination_required INTEGER NOT NULL DEFAULT 0
  CHECK (payment_destination_required IN (0, 1));
ALTER TABLE payment_requests ADD COLUMN receipt_judgement TEXT NOT NULL DEFAULT 'manual_review'
  CHECK (receipt_judgement IN ('looks_valid', 'manual_review', 'likely_not_receipt'));
ALTER TABLE payment_requests ADD COLUMN receipt_judgement_reasons TEXT NOT NULL DEFAULT '';
ALTER TABLE payment_requests ADD COLUMN receipt_warning_acknowledged_at TEXT;
ALTER TABLE payment_requests ADD COLUMN receipt_warning_explanation TEXT NOT NULL DEFAULT '';
ALTER TABLE payment_requests ADD COLUMN receipt_override_by TEXT NOT NULL DEFAULT '';
ALTER TABLE payment_requests ADD COLUMN receipt_override_at TEXT;
ALTER TABLE payment_requests ADD COLUMN receipt_override_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE payment_requests ADD COLUMN first_approval_user_id INTEGER REFERENCES users(id);
ALTER TABLE payment_requests ADD COLUMN second_approval_user_id INTEGER REFERENCES users(id);

CREATE TABLE expense_drafts (
  id                       INTEGER PRIMARY KEY,
  token                    TEXT NOT NULL UNIQUE,
  user_id                  INTEGER NOT NULL REFERENCES users(id),
  chapter_id               TEXT NOT NULL REFERENCES chapters(id),
  amount_pence             INTEGER NOT NULL CHECK (amount_pence > 0),
  purpose                  TEXT NOT NULL,
  receipt_url              TEXT NOT NULL DEFAULT '',
  receipt_id               INTEGER NOT NULL REFERENCES receipts(id),
  receipt_sha256           TEXT NOT NULL,
  receipt_judgement        TEXT NOT NULL CHECK (receipt_judgement IN ('looks_valid', 'manual_review', 'likely_not_receipt')),
  receipt_judgement_reasons TEXT NOT NULL DEFAULT '',
  created_at               TEXT NOT NULL,
  expires_at               TEXT NOT NULL,
  submitted_request_id     INTEGER REFERENCES payment_requests(id)
);
CREATE INDEX expense_drafts_by_user ON expense_drafts(user_id, expires_at);

CREATE TABLE bank_detail_reveal_events (
  id                     INTEGER PRIMARY KEY,
  request_id             INTEGER NOT NULL REFERENCES payment_requests(id),
  destination_version_id INTEGER NOT NULL REFERENCES payment_destination_versions(id),
  actor_user_id          INTEGER NOT NULL REFERENCES users(id),
  actor                  TEXT NOT NULL,
  reason                 TEXT NOT NULL,
  revealed_at            TEXT NOT NULL
);
CREATE INDEX bank_reveals_by_request ON bank_detail_reveal_events(request_id, revealed_at DESC);

CREATE TABLE bank_detail_purge_runs (
  id             INTEGER PRIMARY KEY,
  run_at         TEXT NOT NULL,
  actor          TEXT NOT NULL,
  mode           TEXT NOT NULL CHECK (mode IN ('dry_run', 'apply')),
  profile_count  INTEGER NOT NULL,
  snapshot_count INTEGER NOT NULL,
  detail         TEXT NOT NULL
);

CREATE TABLE chapter_membership_events (
  id            INTEGER PRIMARY KEY,
  membership_id INTEGER NOT NULL REFERENCES chapter_memberships(id),
  occurred_at   TEXT NOT NULL,
  actor         TEXT NOT NULL,
  action        TEXT NOT NULL CHECK (action IN ('revoked', 'reactivated', 'expired')),
  reason        TEXT NOT NULL
);
CREATE INDEX membership_events_by_membership ON chapter_membership_events(membership_id, occurred_at DESC);

CREATE TABLE chapter_events (
  id          INTEGER PRIMARY KEY,
  chapter_id  TEXT NOT NULL REFERENCES chapters(id),
  occurred_at TEXT NOT NULL,
  actor       TEXT NOT NULL,
  action      TEXT NOT NULL CHECK (action IN ('status_changed', 'closed')),
  note        TEXT NOT NULL
);

ALTER TABLE chapter_case_events ADD COLUMN visible_to_chapter INTEGER NOT NULL DEFAULT 0
  CHECK (visible_to_chapter IN (0, 1));
ALTER TABLE chapter_case_events ADD COLUMN bank_transaction_id INTEGER REFERENCES bank_transactions(id);

ALTER TABLE notifications ADD COLUMN template_version TEXT NOT NULL DEFAULT 'legacy-text-v1';
ALTER TABLE notifications ADD COLUMN html_body TEXT NOT NULL DEFAULT '';
ALTER TABLE notifications ADD COLUMN idempotency_key TEXT;
ALTER TABLE notifications ADD COLUMN provider_id TEXT;
ALTER TABLE notifications ADD COLUMN provider_status TEXT NOT NULL DEFAULT 'queued';
ALTER TABLE notifications ADD COLUMN suppressed_at TEXT;
ALTER TABLE notifications ADD COLUMN suppression_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE notifications ADD COLUMN invitation_id INTEGER REFERENCES chapter_invitations(id);
CREATE UNIQUE INDEX notifications_idempotency ON notifications(idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX notifications_provider_id ON notifications(provider_id) WHERE provider_id IS NOT NULL;

CREATE TABLE notification_provider_events (
  id                INTEGER PRIMARY KEY,
  provider_event_id TEXT NOT NULL UNIQUE,
  provider_email_id TEXT NOT NULL,
  event_type        TEXT NOT NULL,
  occurred_at       TEXT NOT NULL,
  received_at       TEXT NOT NULL,
  payload_redacted  TEXT NOT NULL DEFAULT ''
);
CREATE INDEX notification_events_by_email ON notification_provider_events(provider_email_id, occurred_at DESC);

CREATE TABLE recovery_sessions (
  id           TEXT PRIMARY KEY,
  role         TEXT NOT NULL CHECK (role IN ('treasurer', 'director')),
  label        TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  revoked_at   TEXT,
  last_used_at TEXT
);

UPDATE settings
SET label='Second national-officer approval threshold',
    help='Payments at or above this amount need one Treasurer and one President approval, recorded by two people.',
    updated_at='2026-08-19T23:00:00.000Z'
WHERE key='approval.director_threshold_pence';
UPDATE settings
SET label='Retired chapter mentor rule',
    help='Retired. Kept only so historical records remain intelligible; it is not shown or enforced.',
    updated_at='2026-08-19T23:00:00.000Z'
WHERE key='approval.mentor_rule_text';
UPDATE settings
SET help='A national officer cannot approve their own claim; it routes to the other officer.',
    updated_at='2026-08-19T23:00:00.000Z'
WHERE key='approval.self_approval_blocked';
-- seedSettings runs only during reconstruct, never at boot, so on a production
-- database this key does not exist yet and a bare UPDATE would affect no rows.
-- Upsert so the canonical origin is actually recorded either way.
INSERT INTO settings (key, value, kind, label, help, updated_at)
VALUES (
  'app.base_url',
  'https://treasury.example.org',
  'text',
  'Public address of this app',
  'Canonical Treasury origin for notification links. Runtime RAISE_PUBLIC_URL remains authoritative.',
  '2026-08-19T23:00:00.000Z'
)
ON CONFLICT(key) DO UPDATE SET
  value='https://treasury.example.org',
  help='Canonical Treasury origin for notification links. Runtime RAISE_PUBLIC_URL remains authoritative.',
  updated_at='2026-08-19T23:00:00.000Z';

-- Delivery stays fail-closed. Every unsent invitation from before the Resend
-- cutover is stale because its content was not frozen/versioned and its link
-- may have been revoked or replaced.
UPDATE notifications
SET suppressed_at = '2026-08-19T23:00:00.000Z',
    suppression_reason = 'Suppressed at Resend cutover: stale pre-v11 invitation must not be delivered.',
    provider_status = 'suppressed'
WHERE kind = 'chapter_invitation' AND sent_at IS NULL AND suppressed_at IS NULL;

-- Sample scenario (Alumni): retain the original £80 award and append its return
-- to National unrestricted because the award went unused. No bank row is created.
INSERT INTO ledger_entries
  (entry_date, kind, chapter_id, fund, designated_to, amount_pence, category, description,
   bank_transaction_id, transfer_group, source, needs_review, review_note, created_at)
SELECT '2026-08-19', 'internal', 'alumni', 'chapter_restricted', NULL, -8000,
       'budget_allocation', 'Unused Alumni award reversed (sample scenario: award not drawn in FY2025/26)',
       NULL, 'TRF-2026-08-19-ALUMNI-RETURN', 'treasurer-approved-treatment', 0, '', '2026-08-19T23:00:00.000Z'
WHERE EXISTS (SELECT 1 FROM ledger_entries WHERE transfer_group = 'TRF-2025-09-30-CHAPTER-FUNDING' AND chapter_id = 'alumni' AND amount_pence = 8000)
  AND NOT EXISTS (SELECT 1 FROM ledger_entries WHERE transfer_group = 'TRF-2026-08-19-ALUMNI-RETURN');
INSERT INTO ledger_entries
  (entry_date, kind, chapter_id, fund, designated_to, amount_pence, category, description,
   bank_transaction_id, transfer_group, source, needs_review, review_note, created_at)
SELECT '2026-08-19', 'internal', 'national', 'unrestricted', NULL, 8000,
       'budget_allocation', 'Unused Alumni award returned to National unrestricted',
       NULL, 'TRF-2026-08-19-ALUMNI-RETURN', 'treasurer-approved-treatment', 0, '', '2026-08-19T23:00:00.000Z'
WHERE EXISTS (SELECT 1 FROM ledger_entries WHERE transfer_group = 'TRF-2026-08-19-ALUMNI-RETURN' AND chapter_id = 'alumni')
  AND NOT EXISTS (SELECT 1 FROM ledger_entries WHERE transfer_group = 'TRF-2026-08-19-ALUMNI-RETURN' AND chapter_id = 'national');

-- Sample scenario (Cambridge): reverse both unsupported synthetic groups, then add the
-- single £3,000 Cambridge-to-AMF classification. The old rows stay in the
-- audit trail and the net fund effect is unchanged.
INSERT INTO ledger_entries
  (entry_date, kind, chapter_id, fund, designated_to, amount_pence, category, description,
   bank_transaction_id, transfer_group, source, needs_review, review_note, created_at)
SELECT '2026-08-19', 'internal', chapter_id, fund, designated_to, -amount_pence, 'reclassification',
       'Sample: audit reversal of the unsupported legacy Cambridge £3,500-out/£500-back representation',
       NULL, 'TRF-2026-08-19-CAMBRIDGE-RESTATEMENT', 'treasurer-approved-treatment', 0, '', '2026-08-19T23:00:00.000Z'
FROM ledger_entries
WHERE transfer_group IN ('TRF-2026-05-12-CAMBRIDGE-RESERVES', 'TRF-2026-05-19-CAMBRIDGE-RESIDUAL')
  AND NOT EXISTS (SELECT 1 FROM ledger_entries WHERE transfer_group = 'TRF-2026-08-19-CAMBRIDGE-RESTATEMENT');
INSERT INTO ledger_entries
  (entry_date, kind, chapter_id, fund, designated_to, amount_pence, category, description,
   bank_transaction_id, transfer_group, source, needs_review, review_note, created_at)
SELECT '2026-05-19', 'internal', 'cambridge', 'chapter_restricted', NULL, -300000, 'reclassification',
       'Cambridge reserves applied to the £3,000 AMF matching contribution (sample scenario). The unsupported legacy £3,500 line and assumed £500 return are not reconstructed.',
       NULL, 'TRF-2026-05-19-CAMBRIDGE-MATCH', 'treasurer-approved-treatment', 0, '', '2026-08-19T23:00:00.000Z'
WHERE NOT EXISTS (SELECT 1 FROM ledger_entries WHERE transfer_group = 'TRF-2026-05-19-CAMBRIDGE-MATCH');
INSERT INTO ledger_entries
  (entry_date, kind, chapter_id, fund, designated_to, amount_pence, category, description,
   bank_transaction_id, transfer_group, source, needs_review, review_note, created_at)
SELECT '2026-05-19', 'internal', 'national', 'amf_pass_through', NULL, 300000, 'match_funding_income',
       'Held for AMF: £3,000 matching contribution funded by Cambridge (sample scenario)',
       NULL, 'TRF-2026-05-19-CAMBRIDGE-MATCH', 'treasurer-approved-treatment', 0, '', '2026-08-19T23:00:00.000Z'
WHERE EXISTS (SELECT 1 FROM ledger_entries WHERE transfer_group = 'TRF-2026-05-19-CAMBRIDGE-MATCH' AND chapter_id = 'cambridge')
  AND NOT EXISTS (SELECT 1 FROM ledger_entries WHERE transfer_group = 'TRF-2026-05-19-CAMBRIDGE-MATCH' AND chapter_id = 'national');

-- Sample scenario (designated gift): reverse the unsupported release into unrestricted funds.
-- The opening designated liability is therefore restored and remains pending.
INSERT INTO ledger_entries
  (entry_date, kind, chapter_id, fund, designated_to, amount_pence, category, description,
   bank_transaction_id, transfer_group, source, needs_review, review_note, created_at)
SELECT '2026-08-19', 'internal', 'national', 'unrestricted', NULL, -8000, 'reclassification',
       'Sample: reverse the unsupported release of the donor-restricted designated gift',
       NULL, 'TRF-2026-08-19-DESIGNATED-RESTORE', 'treasurer-approved-treatment', 0, '', '2026-08-19T23:00:00.000Z'
WHERE EXISTS (SELECT 1 FROM ledger_entries WHERE transfer_group = 'TRF-2026-05-21-DESIGNATED-RELEASE' AND fund = 'unrestricted' AND amount_pence = 8000)
  AND NOT EXISTS (SELECT 1 FROM ledger_entries WHERE transfer_group = 'TRF-2026-08-19-DESIGNATED-RESTORE');
INSERT INTO ledger_entries
  (entry_date, kind, chapter_id, fund, designated_to, amount_pence, category, description,
   bank_transaction_id, transfer_group, source, needs_review, review_note, created_at)
SELECT '2026-08-19', 'internal', 'national', 'designated', 'Example Partner Charity', 8000, 'reclassification',
       'Sample: restore donor-restricted £80 to designated pending while the original recipient route is checked',
       NULL, 'TRF-2026-08-19-DESIGNATED-RESTORE', 'treasurer-approved-treatment', 0, '', '2026-08-19T23:00:00.000Z'
WHERE EXISTS (SELECT 1 FROM ledger_entries WHERE transfer_group = 'TRF-2026-08-19-DESIGNATED-RESTORE' AND fund = 'unrestricted')
  AND NOT EXISTS (SELECT 1 FROM ledger_entries WHERE transfer_group = 'TRF-2026-08-19-DESIGNATED-RESTORE' AND fund = 'designated');

-- Append one review event for each sample treatment before clearing its old
-- decision flag. The previous review note remains immutable in the event.
INSERT INTO ledger_review_events
  (ledger_entry_id, occurred_at, actor, action, decision_note,
   previous_chapter_id, resulting_chapter_id, previous_fund, resulting_fund,
   previous_category, resulting_category, previous_description, resulting_description, previous_review_note)
SELECT id, '2026-08-19T23:00:00.000Z', 'Treasurer', 'confirmed',
       'Sample treatment: unused £80 Alumni award returned to National unrestricted because it was not drawn in FY2025/26.',
       chapter_id, chapter_id, fund, fund, category, category, description, description, review_note
FROM ledger_entries WHERE transfer_group = 'TRF-2025-09-30-CHAPTER-FUNDING' AND chapter_id = 'alumni' AND amount_pence = 8000 AND needs_review = 1;
INSERT INTO ledger_review_events
  (ledger_entry_id, occurred_at, actor, action, decision_note,
   previous_chapter_id, resulting_chapter_id, previous_fund, resulting_fund,
   previous_category, resulting_category, previous_description, resulting_description, previous_review_note)
SELECT id, '2026-08-19T23:00:00.000Z', 'Treasurer', 'confirmed',
       'Sample treatment: synthetic £3,500-out/£500-back representation replaced with one £3,000 Cambridge-to-AMF reclassification.',
       chapter_id, chapter_id, fund, fund, category, category, description, description, review_note
FROM ledger_entries WHERE transfer_group = 'TRF-2026-05-19-CAMBRIDGE-RESIDUAL' AND chapter_id = 'national' AND amount_pence = -50000 AND needs_review = 1;
INSERT INTO ledger_review_events
  (ledger_entry_id, occurred_at, actor, action, decision_note,
   previous_chapter_id, resulting_chapter_id, previous_fund, resulting_fund,
   previous_category, resulting_category, previous_description, resulting_description, previous_review_note)
SELECT id, '2026-08-19T23:00:00.000Z', 'Treasurer', 'confirmed',
       'Sample treatment: restricted £80 gift restored to designated pending; no recipient payment is recorded in the sample books.',
       chapter_id, chapter_id, fund, fund, category, category, description, description, review_note
FROM ledger_entries WHERE transfer_group = 'TRF-2026-05-21-DESIGNATED-RELEASE' AND chapter_id = 'national' AND amount_pence = 8000 AND needs_review = 1;

UPDATE ledger_entries SET needs_review = 0, review_note = ''
WHERE (transfer_group = 'TRF-2025-09-30-CHAPTER-FUNDING' AND chapter_id = 'alumni' AND amount_pence = 8000)
   OR (transfer_group = 'TRF-2026-05-19-CAMBRIDGE-RESIDUAL' AND chapter_id = 'national' AND amount_pence = -50000)
   OR (transfer_group = 'TRF-2026-05-21-DESIGNATED-RELEASE' AND chapter_id = 'national' AND amount_pence = 8000);

UPDATE settings
SET help = 'Requests at or above this amount require one current Treasurer and one current President approval, recorded by two people. It is an approval control, not a submission cap.',
    updated_at = '2026-08-19T23:00:00.000Z'
WHERE key = 'approval.director_threshold_pence';

PRAGMA user_version = 11;
COMMIT;
PRAGMA foreign_keys = ON;

-- Schema version 9.
--
-- Adds a compact, append-only budget history and carries three illustrative
-- sample-book resolutions into an existing persistent database. (The
-- scenarios, amounts and dates are synthetic demo data.)
-- A fresh reconstruction receives the same decisions from the reconstruction
-- seeds; the conditional INSERTs below intentionally do nothing before those
-- source rows exist.

BEGIN;

CREATE TABLE budget_events (
  id           INTEGER PRIMARY KEY,
  budget_id    INTEGER NOT NULL REFERENCES budgets(id),
  kind         TEXT NOT NULL CHECK (kind IN ('created', 'approved', 'historical_import', 'auto_closed', 'decision')),
  occurred_at  TEXT NOT NULL,
  actor        TEXT NOT NULL,
  amount_pence INTEGER,
  detail       TEXT NOT NULL
);
CREATE INDEX budget_events_by_budget ON budget_events (budget_id, occurred_at DESC, id DESC);

-- Sample scenario: an unused £65 matching receipt held for AMF is redesignated
-- to national funds once the payer's written consent is on file. This is an
-- internal reclassification: no cash crosses the bank boundary and the pair
-- must net to zero.
INSERT INTO ledger_entries
  (entry_date, kind, chapter_id, fund, designated_to, amount_pence, category, description,
   bank_transaction_id, transfer_group, source, needs_review, review_note, created_at)
SELECT
  '2026-08-14', 'internal', 'durham', 'amf_pass_through', NULL, -6500, 'reclassification',
  'Sample scenario: unused Durham matching receipt released to national funds on written payer consent',
  NULL, 'TRF-2026-08-14-DURHAM-REDESIGNATION', 'donor-written-consent', 0, '', '2026-08-14T00:00:00.000Z'
WHERE EXISTS (
  SELECT 1 FROM ledger_entries
  WHERE entry_date = '2026-03-16' AND chapter_id = 'durham' AND fund = 'amf_pass_through'
    AND amount_pence = 6500 AND category = 'match_funding_income'
)
AND NOT EXISTS (SELECT 1 FROM ledger_entries WHERE transfer_group = 'TRF-2026-08-14-DURHAM-REDESIGNATION');

INSERT INTO ledger_entries
  (entry_date, kind, chapter_id, fund, designated_to, amount_pence, category, description,
   bank_transaction_id, transfer_group, source, needs_review, review_note, created_at)
SELECT
  '2026-08-14', 'internal', 'national', 'unrestricted', NULL, 6500, 'reclassification',
  'Sample scenario: unused Durham matching receipt redesignated to national funds on written payer consent',
  NULL, 'TRF-2026-08-14-DURHAM-REDESIGNATION', 'donor-written-consent', 0, '', '2026-08-14T00:00:00.000Z'
WHERE EXISTS (
  SELECT 1 FROM ledger_entries
  WHERE transfer_group = 'TRF-2026-08-14-DURHAM-REDESIGNATION' AND chapter_id = 'durham' AND amount_pence = -6500
)
AND NOT EXISTS (
  SELECT 1 FROM ledger_entries
  WHERE transfer_group = 'TRF-2026-08-14-DURHAM-REDESIGNATION' AND chapter_id = 'national'
);

UPDATE ledger_entries
SET description = 'Restricted Durham triple-match receipt; subsequently redesignated to national funds (sample scenario)',
    needs_review = 0,
    review_note = ''
WHERE entry_date = '2026-03-16'
  AND chapter_id = 'durham'
  AND amount_pence = 6500
  AND fund = 'amf_pass_through'
  AND category = 'match_funding_income';

UPDATE open_items
SET title = 'Durham £65 matching receipt redesignated to national funds',
    answer = 'Sample resolution: written payer consent to redesignate the unused £65 to national funds is the retained evidence. A balanced internal transfer releases the Durham AMF liability and increases National unrestricted funds by £65; no bank transaction is created.',
    status = 'resolved',
    updated_at = '2026-08-14T00:00:00.000Z'
WHERE ref = 'OI-2';

UPDATE open_items
SET title = 'FY2025/26 £380 of unallocated budget authority lapsed',
    answer = 'Sample resolution: only £720 of the £1,100 chapter-funding budget was allocated. The remaining £380 never left National unrestricted funds, so year-end closes the unused budget authority and records the lapse in the budget history. No return transaction is posted because that would double-count money which never moved.',
    status = 'resolved',
    updated_at = '2026-08-14T00:00:00.000Z'
WHERE ref = 'OI-6';

UPDATE open_items
SET title = 'Sample unsupported legacy note (£52.18) retired',
    answer = 'Sample resolution: the amount appears in only one sample workbook and is absent from the sample prior-year accounts, the opening position and the bank-backed ledger. The unsupported note is retired with no receivable, write-off expense or cash-ledger entry.',
    status = 'resolved',
    updated_at = '2026-08-14T00:00:00.000Z'
WHERE ref = 'OI-8';

PRAGMA user_version = 9;

COMMIT;

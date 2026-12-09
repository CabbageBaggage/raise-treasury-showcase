-- Schema version 10.
--
-- Turns ledger review flags into an auditable Treasurer workflow, records
-- illustrative review decisions on the synthetic sample books, and adds a
-- PII-minimised platform import.

BEGIN;

ALTER TABLE ledger_entries ADD COLUMN review_state TEXT NOT NULL DEFAULT 'decision_needed'
  CHECK (review_state IN ('decision_needed', 'evidence_needed', 'blocked'));

CREATE TABLE platform_donations (
  id                            TEXT PRIMARY KEY,
  import_id                     INTEGER NOT NULL REFERENCES imports(id),
  created_at                    INTEGER NOT NULL,
  charity                       TEXT NOT NULL,
  fundraiser_id                 TEXT NOT NULL REFERENCES fundraisers(id),
  donation_amount_pence         INTEGER NOT NULL,
  match_funding_amount_pence    INTEGER NOT NULL,
  contribution_amount_pence     INTEGER NOT NULL,
  gift_aid_amount_pence         INTEGER NOT NULL
);
CREATE INDEX platform_donations_by_fundraiser_date ON platform_donations (fundraiser_id, created_at);

UPDATE ledger_entries
SET review_state = 'blocked'
WHERE needs_review = 1
  AND entry_date = '2026-04-17'
  AND chapter_id = 'national'
  AND category = 'donation_income'
  AND amount_pence = 841148;

UPDATE ledger_entries
SET review_state = 'evidence_needed'
WHERE needs_review = 1
  AND entry_date = '2026-07-14'
  AND chapter_id = 'national'
  AND category = 'other'
  AND amount_pence IN (-3415, -2968);

CREATE TABLE ledger_review_events (
  id                      INTEGER PRIMARY KEY,
  ledger_entry_id         INTEGER NOT NULL REFERENCES ledger_entries(id),
  occurred_at             TEXT NOT NULL,
  actor                   TEXT NOT NULL,
  action                  TEXT NOT NULL CHECK (action IN ('confirmed', 'reclassified')),
  decision_note           TEXT NOT NULL,
  previous_chapter_id     TEXT NOT NULL REFERENCES chapters(id),
  resulting_chapter_id    TEXT NOT NULL REFERENCES chapters(id),
  previous_fund           TEXT NOT NULL,
  resulting_fund          TEXT NOT NULL,
  previous_category       TEXT NOT NULL,
  resulting_category      TEXT NOT NULL,
  previous_description    TEXT NOT NULL,
  resulting_description   TEXT NOT NULL,
  previous_review_note    TEXT NOT NULL
);
CREATE INDEX ledger_review_events_by_entry ON ledger_review_events (ledger_entry_id, occurred_at DESC, id DESC);

UPDATE ledger_entries
SET review_note = 'Sample scenario. This is the Alumni side of the balanced 30 September award: £720 left National and arrived as Durham £200, Edinburgh £240, UCL £200 and Alumni £80. The separate £380 was never transferred and has already lapsed. If national funding is treated as a soft loan, the ledger still records no repayment schedule or repayment evidence. Decide whether this £80 is a grant or remains repayable.'
WHERE transfer_group = 'TRF-2025-09-30-CHAPTER-FUNDING'
  AND chapter_id = 'alumni'
  AND amount_pence = 8000
  AND needs_review = 1;

UPDATE ledger_entries
SET review_note = 'Sample scenario. This was not a £3,500 bank payment. A legacy internal sheet recorded £3,500 moving from Cambridge to its pending-donation pot on 12 May; the Co-op payment supports £3,000 of Cambridge-funded matching on 19 May. The current £3,500 in / £500 back entries net to £3,000. Confirm whether to replace them with one direct £3,000 internal reclassification.'
WHERE transfer_group = 'TRF-2026-05-19-CAMBRIDGE-RESIDUAL'
  AND chapter_id = 'national' AND amount_pence = -50000 AND needs_review = 1;

UPDATE ledger_entries
SET review_note = 'Sample scenario. £80 was carried from FY2024/25 as money designated to a partner charity that could not accept it, with a note to redirect it to a similar charity. On 21 May it was released internally to unrestricted funds; no bank payment was made. Decide whether to uphold the earlier instruction and choose an alternative charity, or formally supersede it and retain the money for Raise.'
WHERE transfer_group = 'TRF-2026-05-21-DESIGNATED-RELEASE'
  AND chapter_id = 'national' AND amount_pence = 8000 AND needs_review = 1;

-- Illustrative review confirmations on the sample books. Each event is
-- inserted before its flag is cleared, preserving the original review note.
INSERT INTO ledger_review_events
  (ledger_entry_id, occurred_at, actor, action, decision_note,
   previous_chapter_id, resulting_chapter_id, previous_fund, resulting_fund,
   previous_category, resulting_category, previous_description, resulting_description,
   previous_review_note)
SELECT id, '2026-08-14T17:10:00.000Z', 'Treasurer', 'confirmed',
       'Sample review: confirmed as sponsorship for Durham chapter; the receipt belongs in Durham chapter-restricted funds.',
       chapter_id, chapter_id, fund, fund, category, category, description, description, review_note
FROM ledger_entries
WHERE entry_date = '2025-11-07' AND chapter_id = 'durham' AND amount_pence = 22000
  AND category = 'sponsorship_income' AND needs_review = 1;

UPDATE ledger_entries SET needs_review = 0, review_note = ''
WHERE entry_date = '2025-11-07' AND chapter_id = 'durham' AND amount_pence = 22000
  AND category = 'sponsorship_income' AND needs_review = 1;

INSERT INTO ledger_review_events
  (ledger_entry_id, occurred_at, actor, action, decision_note,
   previous_chapter_id, resulting_chapter_id, previous_fund, resulting_fund,
   previous_category, resulting_category, previous_description, resulting_description,
   previous_review_note)
SELECT id, '2026-08-14T17:10:00.000Z', 'Treasurer', 'confirmed',
       'Sample review: both 14 July 2026 national expense payments remain classified as Other.',
       chapter_id, chapter_id, fund, fund, category, category, description, description, review_note
FROM ledger_entries
WHERE entry_date = '2026-07-14' AND chapter_id = 'national'
  AND amount_pence IN (-3415, -2968) AND category = 'other' AND needs_review = 1;

UPDATE ledger_entries SET needs_review = 0, review_note = ''
WHERE entry_date = '2026-07-14' AND chapter_id = 'national'
  AND amount_pence IN (-3415, -2968) AND category = 'other' AND needs_review = 1;

-- In the sample books, the imported FY2025/26 proposal sets no spending limits
-- for chapter activity, bank charges or the two National costs the sample
-- review classifies as Other. Zero-plan lines record that: they provide exact
-- attribution without inventing retrospective budget authority.
INSERT INTO budget_lines (budget_id, chapter_id, category, kind, amount_pence, description)
SELECT b.id, 'cambridge', 'chapter_activity', 'cost', 0,
       'Cambridge chapter activity: not budgeted in the original sample FY2025/26 proposal.'
FROM budgets b
WHERE b.financial_year = '2025/26'
  AND NOT EXISTS (
    SELECT 1 FROM budget_lines bl
    WHERE bl.budget_id = b.id AND bl.chapter_id = 'cambridge'
      AND bl.category = 'chapter_activity' AND bl.kind = 'cost'
  );

INSERT INTO budget_lines (budget_id, chapter_id, category, kind, amount_pence, description)
SELECT b.id, 'durham', 'chapter_activity', 'cost', 0,
       'Durham chapter activity: not budgeted in the original sample FY2025/26 proposal.'
FROM budgets b
WHERE b.financial_year = '2025/26'
  AND NOT EXISTS (
    SELECT 1 FROM budget_lines bl
    WHERE bl.budget_id = b.id AND bl.chapter_id = 'durham'
      AND bl.category = 'chapter_activity' AND bl.kind = 'cost'
  );

INSERT INTO budget_lines (budget_id, chapter_id, category, kind, amount_pence, description)
SELECT b.id, 'national', 'bank_charges', 'cost', 0,
       'Bank charges: not budgeted in the original sample FY2025/26 proposal.'
FROM budgets b
WHERE b.financial_year = '2025/26'
  AND NOT EXISTS (
    SELECT 1 FROM budget_lines bl
    WHERE bl.budget_id = b.id AND bl.chapter_id = 'national'
      AND bl.category = 'bank_charges' AND bl.kind = 'cost'
  );

INSERT INTO budget_lines (budget_id, chapter_id, category, kind, amount_pence, description)
SELECT b.id, 'national', 'other', 'cost', 0,
       'Other National costs: not budgeted in the original sample FY2025/26 proposal.'
FROM budgets b
WHERE b.financial_year = '2025/26'
  AND NOT EXISTS (
    SELECT 1 FROM budget_lines bl
    WHERE bl.budget_id = b.id AND bl.chapter_id = 'national'
      AND bl.category = 'other' AND bl.kind = 'cost'
  );

-- Exact scope/category matching attributes the 27 sample operating costs.
-- Reclassifications, budget allocations, AMF pass-through and designated
-- funds are deliberately absent: negative ledger legs are not automatically
-- expenditure merely because their sign is negative.
UPDATE ledger_entries
SET budget_line_id = (
  SELECT bl.id
  FROM budget_lines bl
  JOIN budgets b ON b.id = bl.budget_id
  WHERE b.financial_year = '2025/26'
    AND bl.kind = 'cost'
    AND bl.chapter_id = ledger_entries.chapter_id
    AND bl.category = ledger_entries.category
)
WHERE budget_line_id IS NULL
  AND kind = 'external'
  AND amount_pence < 0
  AND entry_date >= '2025-08-01' AND entry_date <= '2026-07-31'
  AND fund IN ('unrestricted', 'chapter_restricted')
  AND (
    (chapter_id = 'cambridge' AND category = 'chapter_activity')
    OR (chapter_id = 'durham' AND category = 'chapter_activity')
    OR (chapter_id = 'national' AND category IN ('bank_charges', 'other'))
  );

INSERT INTO budget_events (budget_id, kind, occurred_at, actor, amount_pence, detail)
SELECT b.id, 'decision', '2026-08-14T17:10:00.000Z', 'Treasurer', 125660,
       'Attributed 27 historical operating-cost postings totalling £1,256.60 in the sample books by exact financial year, chapter and category. Four zero-plan lines show that the sample FY2025/26 proposal assigned these costs no amount. Internal allocations, reclassifications and charity pass-through payments remain outside operating budget pots.'
FROM budgets b
WHERE b.financial_year = '2025/26'
  AND 27 = (
    SELECT COUNT(*)
    FROM ledger_entries le
    JOIN budget_lines bl ON bl.id = le.budget_line_id
    WHERE bl.budget_id = b.id
      AND (
        (bl.chapter_id = 'cambridge' AND bl.category = 'chapter_activity')
        OR (bl.chapter_id = 'durham' AND bl.category = 'chapter_activity')
        OR (bl.chapter_id = 'national' AND bl.category IN ('bank_charges', 'other'))
      )
  )
  AND -125660 = (
    SELECT COALESCE(SUM(le.amount_pence), 0)
    FROM ledger_entries le
    JOIN budget_lines bl ON bl.id = le.budget_line_id
    WHERE bl.budget_id = b.id
      AND (
        (bl.chapter_id = 'cambridge' AND bl.category = 'chapter_activity')
        OR (bl.chapter_id = 'durham' AND bl.category = 'chapter_activity')
        OR (bl.chapter_id = 'national' AND bl.category IN ('bank_charges', 'other'))
      )
  )
  AND NOT EXISTS (
    SELECT 1 FROM budget_events e
    WHERE e.budget_id = b.id AND e.kind = 'decision'
      AND e.detail LIKE 'Attributed 27 historical operating-cost postings%'
  );

PRAGMA user_version = 10;

COMMIT;

-- Schema version 3.
--
-- Adds the audit record for general bank-row posting and applies two sample
-- review resolutions to the demo books. (All amounts, dates and outcomes are
-- illustrative and match the synthetic sample books.)

CREATE TABLE bank_posting_events (
  id                  INTEGER PRIMARY KEY,
  bank_transaction_id INTEGER NOT NULL UNIQUE REFERENCES bank_transactions(id),
  actor               TEXT NOT NULL,
  note                TEXT NOT NULL DEFAULT '',
  posted_at           TEXT NOT NULL
);

-- Sample scenario: the duplicate heuristic surfaces two same-payee/same-amount
-- pairs; on review all four bank payments are valid, distinct expenses, so the
-- warnings are cleared as false positives.
UPDATE ledger_entries
SET description = 'Chapter expense reimbursement (duplicate warning reviewed; valid, distinct payment)',
    needs_review = 0,
    review_note = ''
WHERE (entry_date = '2025-10-20' AND amount_pence = -6840)
   OR (entry_date = '2025-12-05' AND amount_pence = -6840)
   OR (entry_date = '2026-04-02' AND amount_pence = -1325)
   OR (entry_date = '2026-05-19' AND amount_pence = -1325);

UPDATE open_items
SET title = 'Sample: duplicate warnings reviewed (£68.40 and £13.25 pairs)',
    answer = 'Sample resolution: on review the funds were distributed correctly. The two warnings were false positives from the deliberately cautious duplicate heuristic; all four payments remain valid chapter expenditure and no recovery or write-off is required.',
    status = 'resolved',
    updated_at = '2026-08-11T00:00:00.000Z'
WHERE ref = 'OI-1';

-- Sample scenario: Stripe deducts £162.62 before payout; the charity restores
-- the AMF liability to the gross donation amount from unrestricted funds, and
-- the full £8,574.10 is then paid to AMF. No second fee liability remains.
UPDATE ledger_entries
SET description = 'Sample: tops the AMF liability up to the gross donated amount of £8,574.10. The sample books pay the full gross on 19 May 2026, so no separate £162.62 liability remains',
    needs_review = 0,
    review_note = ''
WHERE transfer_group = 'TRF-2026-04-17-STRIPE-FEES'
  AND fund = 'amf_pass_through'
  AND amount_pence = 16262;

UPDATE open_items
SET title = 'Return or redesignate the £65 Durham matching receipt',
    answer = 'Sample scenario: match funding other than Cambridge''s £3,000 is paid directly to AMF, so no matching receivable is carried. Sample resolution of the £162.62 question: Stripe deducted the fee before payout, Raise restored the AMF liability from unrestricted funds, and the full gross £8,574.10 was paid on 19/05/2026. A second £162.62 would be an additional unrestricted donation, not settlement of a liability. The £65 Durham receipt must not be forwarded as required 2026 matching: the updated £12,450.00 match total, less Cambridge''s £3,000, equals the £9,450.00 the external matchers paid directly to AMF. Forwarding £65 would overpay the documented match. Keep it restricted and refund the payer, unless they explicitly consent to redesignation as an additional AMF donation or future match funding.',
    amount_pence = 6500,
    updated_at = '2026-08-11T00:00:00.000Z'
WHERE ref = 'OI-2';

UPDATE ledger_entries
SET description = 'Restricted Durham triple-match receipt; refund or written redesignation pending',
    needs_review = 1,
    review_note = 'Sample scenario. Do not forward as required 2026 matching: in the sample books the external matchers pay the full £9,450.00 external target directly to AMF. Refund the payer unless they explicitly consent to redesignation as an additional AMF donation or future match funding.'
WHERE entry_date = '2026-03-16'
  AND amount_pence = 6500
  AND fund = 'amf_pass_through'
  AND category = 'match_funding_income';

UPDATE open_items
SET answer = 'Sample resolution: the sample Co-op export is treated as complete coverage, with no August 2025 transactions. The sample £14,933.04 opening agrees across the sample prior-year accounts, budget and hand-kept ledger; the lone £15,083.04 figure in one sample workbook is treated as a £150 transcription error.',
    status = 'resolved',
    updated_at = '2026-08-11T00:00:00.000Z'
WHERE ref = 'OI-3';

PRAGMA user_version = 3;

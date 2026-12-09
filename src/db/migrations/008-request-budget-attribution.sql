-- Schema version 8: carry the selected budget pot from approval through to
-- the ledger entry created when a payment is matched to the bank.

ALTER TABLE payment_requests ADD COLUMN budget_line_id INTEGER REFERENCES budget_lines(id);

PRAGMA user_version = 8;

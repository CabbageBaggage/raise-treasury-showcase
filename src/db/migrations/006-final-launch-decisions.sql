-- Schema version 6.
--
-- Carry updated settings help text into an already reconstructed database.
-- The setting catalogue had been corrected in code, but an existing database
-- still contained the earlier provisional help text.

UPDATE settings
SET help = 'Payments at or above this amount need the Director''s approval as well as the Treasurer''s. The sample default is £200.',
    updated_at = CURRENT_TIMESTAMP
WHERE key = 'approval.director_threshold_pence';

UPDATE settings
SET help = 'Sample opening balance for the demo books: £14,933.04 at 1 August 2025. The sample assumes no August transactions, and treats a £150-higher figure in one sample source document as a transcription error.',
    updated_at = CURRENT_TIMESTAMP
WHERE key = 'opening.balance_pence';

PRAGMA user_version = 6;

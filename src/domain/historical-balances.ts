import type { Db } from '../db/index.ts';

/** Only evidenced audit reversals are restated. Genuine later decisions retain
 * their recorded dates. No stored ledger row or audit timestamp is changed. */
export const RESTATED_LEDGER_SQL = `SELECT e.*, (CASE WHEN e.transfer_group IN ('TRF-2026-08-19-CAMBRIDGE-RESTATEMENT','TRF-2026-08-19-DESIGNATED-RESTORE')
      THEN COALESCE((SELECT MIN(original.entry_date) FROM ledger_entries original
        WHERE ((e.transfer_group='TRF-2026-08-19-CAMBRIDGE-RESTATEMENT' AND original.transfer_group IN ('TRF-2026-05-12-CAMBRIDGE-RESERVES','TRF-2026-05-19-CAMBRIDGE-RESIDUAL'))
          OR (e.transfer_group='TRF-2026-08-19-DESIGNATED-RESTORE' AND original.transfer_group='TRF-2026-05-21-DESIGNATED-RELEASE'))
          AND original.chapter_id=e.chapter_id AND original.fund=e.fund
          AND original.designated_to IS e.designated_to
          AND original.amount_pence=-e.amount_pence), e.entry_date)
      ELSE e.entry_date END) AS effective_date FROM ledger_entries e`;

export function isHistoricalAuditCorrection(group:string):boolean {
  return group==='TRF-2026-08-19-CAMBRIDGE-RESTATEMENT'||group==='TRF-2026-08-19-DESIGNATED-RESTORE';
}

export function historicalFundBalances(db: Db, before: string): Array<{chapterId:string;fund:string;amount:number}> {
  return db.prepare(`
    WITH restated AS (${RESTATED_LEDGER_SQL})
    SELECT chapter_id AS chapterId, fund, CAST(SUM(amount_pence) AS INTEGER) AS amount
    FROM restated WHERE effective_date < ? GROUP BY chapter_id, fund
  `).all(before) as Array<{chapterId:string;fund:string;amount:number}>;
}

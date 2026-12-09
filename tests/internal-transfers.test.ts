import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { openMemoryDb, type Db } from "../src/db/index.ts";
import { createInternalTransfer } from "../src/domain/internal-transfers.ts";

let db: Db;
beforeEach(() => {
  db = openMemoryDb();
  db.exec(`INSERT INTO chapters (id,name,aliases,status,is_national) VALUES
    ('national','National','','active',1),('durham','Durham','','active',0);
    INSERT INTO ledger_entries (entry_date,kind,chapter_id,fund,amount_pence,category,description,source,created_at)
    VALUES ('2026-08-01','opening','national','unrestricted',100000,'opening_balance','Opening','test','2026-08-01');`);
});

describe("createInternalTransfer", () => {
  test("creates an audited balanced pair without a bank leg", () => {
    const result = createInternalTransfer(db, { entryDate: "2026-09-01", amountPence: 25_000,
      from: { chapterId: "national", fund: "unrestricted" }, to: { chapterId: "durham", fund: "chapter_restricted" },
      category: "budget_allocation", reason: "FY2026/27 chapter allocation", actor: "director@raise.example.org" });
    const rows = db.prepare(`SELECT amount_pence AS amount, bank_transaction_id AS bankId, source FROM ledger_entries WHERE transfer_group = ? ORDER BY amount_pence`).all(result.transferGroup) as unknown as Array<{amount:number;bankId:null;source:string}>;
    assert.deepEqual(rows.map((row) => row.amount), [-25_000, 25_000]);
    assert.equal(rows.reduce((sum, row) => sum + row.amount, 0), 0);
    assert.equal(rows.every((row) => row.bankId === null && row.source.includes("director@raise.example.org")), true);
  });

  test("refuses an overdraft, identical sides, and invalid data without partial writes", () => {
    const before = (db.prepare(`SELECT COUNT(*) AS count FROM ledger_entries WHERE kind='internal'`).get() as {count:number}).count;
    const base = { entryDate: "2026-09-01", amountPence: 100_001, from: { chapterId: "national", fund: "unrestricted" as const }, to: { chapterId: "durham", fund: "chapter_restricted" as const }, category: "budget_allocation" as const, reason: "Annual allocation", actor: "Treasurer" };
    assert.throws(() => createInternalTransfer(db, base), /enough money/);
    assert.throws(() => createInternalTransfer(db, { ...base, amountPence: 1, to: base.from }), /must be different/);
    assert.equal((db.prepare(`SELECT COUNT(*) AS count FROM ledger_entries WHERE kind='internal'`).get() as {count:number}).count, before);
  });
});

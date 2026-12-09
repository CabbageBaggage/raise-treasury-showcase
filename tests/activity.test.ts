import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { openMemoryDb, type Db } from "../src/db/index.ts";
import { activityItems, chapterActivityPosition } from "../src/domain/activity.ts";

function setup(): Db {
  const db = openMemoryDb();
  db.exec(`
    INSERT INTO chapters (id,name,aliases,status,is_national,notes) VALUES
      ('national','National','','active',1,''),
      ('durham','Durham','','active',0,'');
    INSERT INTO imports (id,kind,filename,sha256,imported_at,row_count,notes)
      VALUES (1,'coop-bank','test.csv','activity-test','2026-08-14T00:00:00Z',4,'');
    INSERT INTO bank_transactions (id,import_id,txn_date,amount_pence,counterparty,bank_reference,dedupe_key,source_line) VALUES
      (1,1,'2026-08-02',10000,'Sponsor Ltd','SPONSOR','activity-1',1),
      (2,1,'2026-08-03',-5000,'A Supplier','CARD','activity-2',2),
      (3,1,'2026-08-04',2500,'Unknown payer','INCOMING','activity-3',3),
      (4,1,'2027-08-01',9999,'Next year','LATER','activity-4',4);
    INSERT INTO ledger_entries (entry_date,kind,chapter_id,fund,amount_pence,category,description,bank_transaction_id,source,created_at) VALUES
      ('2026-08-02','external','durham','unrestricted',10000,'sponsorship_income','Local sponsor',1,'test','2026-08-14'),
      ('2026-08-03','external','durham','chapter_restricted',-3000,'chapter_activity','Venue',2,'test','2026-08-14'),
      ('2026-08-03','external','national','unrestricted',-2000,'technology','Software',2,'test','2026-08-14');
    INSERT INTO ledger_entries (entry_date,kind,chapter_id,fund,amount_pence,category,description,transfer_group,source,created_at) VALUES
      ('2026-09-01','internal','durham','chapter_restricted',-7000,'reclassification','Return funds','MOVE-1','test','2026-09-01'),
      ('2026-09-01','internal','national','unrestricted',7000,'reclassification','Return funds','MOVE-1','test','2026-09-01'),
      ('2026-08-01','opening','national','unrestricted',100000,'opening_balance','Opening balance',NULL,'test','2026-08-01');
  `);
  return db;
}

describe("banking-style activity", () => {
  it("groups split bank postings and internal pairs into human movements", () => {
    const db = setup();
    const items = activityItems(db,"2026/27");
    assert.equal(items.length,4);
    assert.deepEqual(items.map((item)=>item.key),["transfer:MOVE-1","bank:3","bank:2","bank:1"]);
    const payment = items.find((item)=>item.key==="bank:2")!;
    assert.equal(payment.amountPence,5000);
    assert.equal(payment.allocations.length,2);
    assert.equal(payment.typeLabel,"Operating payment");
    assert.deepEqual(payment.evidence,[{label:"Bank record",href:"/bank/2"}]);
    const transfer = items.find((item)=>item.key==="transfer:MOVE-1")!;
    assert.equal(transfer.title,"Durham → National");
    assert.equal(transfer.amountPence,7000);
    assert.equal(items.find((item)=>item.key==="bank:3")?.allocations.length,0);
    db.close();
  });

  it("filters by chapter, type, movement and text without losing grouped context", () => {
    const db = setup();
    assert.deepEqual(activityItems(db,"2026/27",{chapterId:"durham"}).map((item)=>item.key),["transfer:MOVE-1","bank:2","bank:1"]);
    assert.deepEqual(activityItems(db,"2026/27",{category:"technology"}).map((item)=>item.key),["bank:2"]);
    assert.deepEqual(activityItems(db,"2026/27",{movement:"in"}).map((item)=>item.key),["bank:3","bank:1"]);
    assert.deepEqual(activityItems(db,"2026/27",{search:"venue"}).map((item)=>item.key),["bank:2"]);
    db.close();
  });

  it("provides an opening position and spendable running balance for a chapter statement", () => {
    const db = setup();
    db.exec(`
      INSERT INTO ledger_entries (entry_date,kind,chapter_id,fund,amount_pence,category,description,source,created_at)
      VALUES ('2026-08-01','opening','durham','chapter_restricted',2000,'opening_balance','Opening balance','test','2026-08-01');
    `);
    const position = chapterActivityPosition(db, "durham", "2026/27");
    assert.deepEqual(position.opening, { spendablePence: 2000, liabilityPence: 0 });
    assert.deepEqual(position.balanceAfterItem.get("bank:1"), { spendablePence: 12000, liabilityPence: 0 });
    assert.deepEqual(position.balanceAfterItem.get("bank:2"), { spendablePence: 9000, liabilityPence: 0 });
    assert.deepEqual(position.balanceAfterItem.get("transfer:MOVE-1"), { spendablePence: 2000, liabilityPence: 0 });
    assert.deepEqual(position.closing, { spendablePence: 2000, liabilityPence: 0 });
    assert.equal(position.asOfDate, "2026-09-01");
    db.close();
  });
});

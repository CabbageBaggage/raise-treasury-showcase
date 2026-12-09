import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { openMemoryDb, type Db } from "../src/db/index.ts";
import { availableFinancialYears, spendingSummary, spendingTransactions } from "../src/domain/spending.ts";

function setup(): Db {
  const db = openMemoryDb();
  db.exec(`
    INSERT INTO chapters (id,name,aliases,status,is_national,notes) VALUES
      ('national','National','','active',1,''),
      ('durham','Durham','','active',0,''),
      ('york','York','','active',0,'');
    INSERT INTO imports (kind,filename,sha256,imported_at,row_count,notes)
      VALUES ('coop-bank','test.csv','spending-test','2026-08-14T00:00:00Z',4,'');
  `);
  return db;
}

function externalSpend(db: Db, id: number, date: string, chapterId: string, amountPence: number, category: string, fund = "chapter_restricted", designatedTo?: string): void {
  db.prepare(`INSERT INTO bank_transactions (id,import_id,txn_date,amount_pence,dedupe_key,source_line) VALUES (?,1,?,?,?,?)`).run(id,date,-amountPence,`bank-${id}`,id);
  db.prepare(`INSERT INTO ledger_entries (entry_date,kind,chapter_id,fund,designated_to,amount_pence,category,description,bank_transaction_id,source,created_at) VALUES (?,'external',?,?,?,?,?,'Payment',?,'test','2026-08-14T00:00:00Z')`).run(date,chapterId,fund,designatedTo ?? null,-amountPence,category,id);
}

describe("financial-year spending summary", () => {
  it("shows operating expenditure separately from charitable funds passed onward", () => {
    const db = setup();
    externalSpend(db,1,"2026-08-02","durham",12000,"chapter_activity");
    externalSpend(db,2,"2027-01-15","york",8000,"technology");
    externalSpend(db,3,"2027-02-01","national",5000,"amf_transfer","amf_pass_through");
    externalSpend(db,4,"2027-03-01","national",2500,"charity_transfer","designated","Local food bank");
    externalSpend(db,5,"2027-08-01","durham",99999,"chapter_activity");
    db.exec(`
      INSERT INTO ledger_entries (entry_date,kind,chapter_id,fund,amount_pence,category,description,transfer_group,source,created_at)
      VALUES ('2026-09-01','internal','durham','chapter_restricted',-30000,'transfer','Move','T1','test','2026-09-01'),
             ('2026-09-01','internal','national','unrestricted',30000,'transfer','Move','T1','test','2026-09-01');
    `);
    const summary = spendingSummary(db,"2026/27");
    assert.equal(summary.operatingPence,20000);
    assert.equal(summary.operatingPaymentCount,2);
    assert.equal(summary.passedOnwardPence,7500);
    assert.equal(summary.passedOnwardPaymentCount,2);
    assert.equal(summary.totalCashOutPence,27500);
    assert.equal(summary.monthly.find((row)=>row.key==="2026-08")?.amountPence,12000);
    assert.equal(summary.monthly.find((row)=>row.key==="2027-01")?.amountPence,8000);
    assert.equal(summary.monthly.find((row)=>row.key==="2027-02")?.amountPence,0);
    assert.equal(summary.monthly.find((row)=>row.key==="2027-03")?.amountPence,0);
    assert.equal(summary.monthly.length,12);
    assert.deepEqual(summary.byChapter.map((row)=>row.label),["Durham","York"]);
    assert.deepEqual(summary.byCategory.map((row)=>row.key),["chapter_activity","technology"]);
    assert.deepEqual(summary.passedOnwardByDestination.map((row)=>[row.label,row.amountPence]),[
      ["Against Malaria Foundation",5000],
      ["Local food bank",2500],
    ]);
    db.close();
  });

  it("filters every total and breakdown to one chapter", () => {
    const db = setup();
    externalSpend(db,1,"2026-08-02","durham",12000,"chapter_activity");
    externalSpend(db,2,"2026-08-03","york",8000,"technology");
    const summary = spendingSummary(db,"2026/27","durham");
    assert.equal(summary.operatingPence,12000);
    assert.equal(summary.totalCashOutPence,12000);
    assert.deepEqual(summary.byChapter.map((row)=>row.key),["durham"]);
    assert.deepEqual(summary.byCategory.map((row)=>row.key),["chapter_activity"]);
    db.close();
  });

  it("drills into chapter and category cards without leaking pass-throughs", () => {
    const db = setup();
    externalSpend(db,1,"2026-08-02","durham",12000,"chapter_activity");
    externalSpend(db,2,"2026-08-03","durham",8000,"technology");
    externalSpend(db,3,"2026-08-04","york",6000,"chapter_activity");
    externalSpend(db,4,"2026-08-05","national",5000,"amf_transfer","amf_pass_through");
    externalSpend(db,5,"2027-08-01","durham",99999,"chapter_activity");

    const durham = spendingTransactions(db,"2026/27",{ chapterId: "durham" });
    assert.deepEqual(durham.map((row)=>[row.entryDate,row.category,row.amountPence]),[
      ["2026-08-03","technology",8000],
      ["2026-08-02","chapter_activity",12000],
    ]);
    const activity = spendingTransactions(db,"2026/27",{ category: "chapter_activity" });
    assert.deepEqual(activity.map((row)=>row.chapterName),["York","Durham"]);
    assert.equal(activity.reduce((sum,row)=>sum+row.amountPence,0),18000);
    assert.equal(spendingTransactions(db,"2026/27").some((row)=>row.category==="amf_transfer"),false);
    db.close();
  });

  it("offers the current year even before it has spending", () => {
    const db = setup();
    assert.deepEqual(availableFinancialYears(db,"2026-08-14"),["2026/27","2025/26"]);
    db.close();
  });
});

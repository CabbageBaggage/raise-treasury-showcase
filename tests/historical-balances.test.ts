import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {buildAccountsReport} from '../src/reports/accounts.ts';
import {chapterActivityPosition,activityItems} from '../src/domain/activity.ts';
import {historicalFundBalances} from '../src/domain/historical-balances.ts';
import {runIntegrityChecks,chapterBalances} from '../src/domain/balances.ts';
import {createBudget,getBudget} from '../src/domain/budget.ts';
import {budgetPlanModel} from '../src/web/pages/budget-plan.ts';
import {openMemoryDb} from '../src/db/index.ts';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after,before} from 'node:test';
import {reconstructedSampleDb,writeMigratedSampleDb} from './helpers/sample-books.ts';

// The "seed" books are the synthetic sample ledger in a simulated schema 8
// shape, upgraded through migrations 009 to 011; "clean" is a fresh
// reconstruction of the same sample bank export.
let directory='';let seedPath='';
before(()=>{directory=mkdtempSync(join(tmpdir(),'raise-historical-'));seedPath=join(directory,'treasury.db');writeMigratedSampleDb(seedPath);});
after(()=>{rmSync(directory,{recursive:true,force:true});});

const openingChapters={alumni:13400,cambridge:343851,durham:23826,edinburgh:24000,glasgow:21437,leeds:2150,oxford:54212,sheffield:150,ucl:23522,warwick:3250,workplaces:1800};
const currentChapters={...openingChapters,alumni:5400};
function checkBooks(db:DatabaseSync) {
  const before=historicalFundBalances(db,'2026-08-01');
  const chapterRows=before.filter(r=>r.fund==='chapter_restricted');
  assert.deepEqual(Object.fromEntries(chapterRows.map(r=>[r.chapterId,r.amount])),openingChapters);
  assert.equal(before.find(r=>r.chapterId==='national'&&r.fund==='unrestricted')?.amount,619826);
  assert.equal(before.find(r=>r.fund==='designated')?.amount,8000);
  assert.equal(before.filter(r=>r.fund==='amf_pass_through').reduce((n,r)=>n+r.amount,0),6500);
  assert.equal(before.reduce((n,r)=>n+r.amount,0),1145924,'opening all funds ties to unchanged bank cash');
  const after=historicalFundBalances(db,'2026-09-01');
  assert.deepEqual(Object.fromEntries(after.filter(r=>r.fund==='chapter_restricted').map(r=>[r.chapterId,r.amount])),currentChapters);
  assert.equal(after.find(r=>r.chapterId==='national'&&r.fund==='unrestricted')?.amount,634326);
  assert.equal(after.reduce((n,r)=>n+r.amount,0),1145924);
  for(const control of runIntegrityChecks(db,1493304))assert.ok(control.passed,control.detail);
}

test('every migrated seed chapter and liability has the evidence-backed historical and current balance',()=>{
  const db=new DatabaseSync(seedPath,{readOnly:true});
  try {const snapshot=db.prepare('SELECT * FROM ledger_entries').all();checkBooks(db);assert.deepEqual(db.prepare('SELECT * FROM ledger_entries').all(),snapshot);}finally{db.close();}
});

test('clean reconstruction and migrated books agree at the year boundary, after consent, and after the sample review treatments',()=>{
  const seed=new DatabaseSync(seedPath,{readOnly:true});const clean=reconstructedSampleDb();
  try {
    checkBooks(clean);
    for(const date of ['2026-05-13','2026-05-19','2026-05-20','2026-05-22','2026-08-01','2026-08-15','2026-08-20','2026-09-01']) {
      assert.deepEqual(historicalFundBalances(seed,date).map(r=>({...r})),historicalFundBalances(clean,date).map(r=>({...r})),date);
    }
    createBudget(clean,'2026/27');const model=budgetPlanModel({db:clean},getBudget(clean,'2026/27')!);
    assert.equal(model.nationalOpening,619826);assert.equal(model.chapterOpening,511598);
    assert.equal(model.nationalOpening+model.chapterOpening,1131424,'operating forecast excludes £80 designated and £65 pending matcher liability');
    assert.equal(model.chapters.find(r=>r.chapter.id==='cambridge')?.opening,343851);
    assert.deepEqual(chapterBalances(seed),chapterBalances(clean));
  }finally{seed.close();clean.close();}
});

test('all monthly opening snapshots tie to dated bank movement and match clean reconstruction chapter by chapter',()=>{
  const seed=new DatabaseSync(seedPath,{readOnly:true});const clean=reconstructedSampleDb();
  try {
    const dates=['2025-09-01','2025-10-01','2025-11-01','2025-12-01','2026-01-01','2026-02-01','2026-03-01','2026-04-01','2026-05-01','2026-06-01','2026-07-01','2026-08-01','2026-09-01'];
    for(const date of dates){
      const bank=seed.prepare('SELECT COALESCE(SUM(amount_pence),0) AS amount FROM bank_transactions WHERE txn_date < ?').get(date) as {amount:number};
      const historical=historicalFundBalances(seed,date);
      assert.equal(historical.reduce((n,r)=>n+r.amount,0),1493304+bank.amount,date);
      assert.deepEqual(historical.map(r=>({...r})),historicalFundBalances(clean,date).map(r=>({...r})),date);
    }
  }finally{seed.close();clean.close();}
});


test('chapter statements and annual accounts agree with restated budget openings and preserve current balances',()=>{
  const seed=new DatabaseSync(seedPath,{readOnly:true});const clean=reconstructedSampleDb();
  try {
    for(const chapter of [...Object.keys(openingChapters),'national','bristol','lse']) {
      for(const year of ['2025/26','2026/27']) {
        const actual=chapterActivityPosition(seed,chapter,year);const expected=chapterActivityPosition(clean,chapter,year);
        assert.deepEqual(actual.opening,expected.opening,`${chapter} ${year} opening`);
        assert.deepEqual(actual.closing,expected.closing,`${chapter} ${year} closing`);
      }
    }
    const cambridge=chapterActivityPosition(seed,'cambridge','2026/27');
    assert.equal(cambridge.opening.spendablePence,343851);assert.equal(cambridge.closing.spendablePence,343851);
    const alumni=chapterActivityPosition(seed,'alumni','2026/27');
    assert.equal(alumni.opening.spendablePence,13400);assert.equal(alumni.closing.spendablePence,5400);
    const prior=buildAccountsReport(seed,'2025/26');const current=buildAccountsReport(seed,'2026/27');
    assert.deepEqual(prior.closingCash,{unrestrictedPence:619826,restrictedPence:526098,endowmentPence:0,totalPence:1145924});
    assert.deepEqual(prior.closingCash,current.openingCash);
    assert.deepEqual(current.closingCash,{unrestrictedPence:634326,restrictedPence:511598,endowmentPence:0,totalPence:1145924});
    assert.deepEqual(prior.liabilities,{amfPassThroughPence:6500,designatedPence:8000,totalPence:14500});
    assert.deepEqual(current.liabilities,{amfPassThroughPence:0,designatedPence:8000,totalPence:8000});
    for(const year of ['2025/26','2026/27'])assert.deepEqual(buildAccountsReport(seed,year).closingCash,buildAccountsReport(clean,year).closingCash);
    const audit=activityItems(seed,'2026/27',{chapterId:'cambridge'}).find(i=>i.key==='transfer:TRF-2026-08-19-CAMBRIDGE-RESTATEMENT')!;
    assert.equal(audit.restatesHistory,true);assert.equal(audit.typeLabel,'Historical audit correction');assert.equal(audit.entryDate,'2026-08-19');
  }finally{seed.close();clean.close();}
});

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {unzipSync,strFromU8} from 'fflate';
import {openMemoryDb} from '../src/db/index.ts';
import {CHAPTERS,listChapterRecords} from '../src/domain/chapters.ts';
import {seedSettings} from '../src/domain/settings.ts';
import {createBudget,addLine,getBudget,updateLine} from '../src/domain/budget.ts';
import {planRevision,saveBudgetPlan,saveBudgetWorkspace,publishBudgetPlan,budgetWorkspace,revertBudgetWorkspace,renderBudgetPlan,budgetPlanModel} from '../src/web/pages/budget-plan.ts';
import {buildBudgetWorkbook} from '../src/reports/budget-workbook.ts';
import type {Ctx} from '../src/web/server.ts';

function fixture() {
  const db=openMemoryDb();
  for(const chapter of CHAPTERS)db.prepare('INSERT INTO chapters (id,name,aliases,status,is_national,notes) VALUES (?,?,?,?,?,?)').run(chapter.id,chapter.name,chapter.aliases.join(', '),chapter.status,chapter.isNational?1:0,chapter.notes??'');
  seedSettings(db);const budget=createBudget(db,'2026/27');
  const cost=addLine(db,budget.id,{chapterId:'national',category:'technology',kind:'cost',amountPence:10000,description:'Technology'});
  const sponsor=addLine(db,budget.id,{chapterId:'national',category:'sponsorship_income',kind:'income',amountPence:70000,description:'Sponsor contributions',legacyUnassignedSponsor:true});
  const ctx={db,role:'treasurer',actor:'Treasurer'} as Ctx;
  const current=getBudget(db,'2026/27')!;
  const form:Record<string,string>={financialYear:'2026/27',revision:planRevision(current),[`amount.${cost}`]:'125.00',[`description.${cost}`]:'Technology costs',[`amount.${sponsor}`]:'700.00',[`description.${sponsor}`]:'Sponsor contributions',[`chapter.${sponsor}`]:'ucl',surplus:'50.00',priorities:'Recruit chapters',assumptions:'',risks:'',treasurerNote:''};
  for(const chapter of listChapterRecords(db,{includeClosed:false}).filter(c=>!c.isNational)){form[`allocation.${chapter.id}`]=chapter.id==='ucl'?'250.00':'0.00';form[`forecast.${chapter.id}`]=chapter.id==='ucl'?'200.00':'0.00';}
  return {db,ctx,form,cost,sponsor};
}

test('one save updates costs, income attribution, chapter plans and notes without changing the ledger',()=>{
  const {db,ctx,form,cost,sponsor}=fixture();const ledger=db.prepare('SELECT * FROM ledger_entries').all();
  saveBudgetPlan(ctx,form);const budget=getBudget(db,'2026/27')!;
  assert.equal(budget.lines.find(line=>line.id===cost)?.amountPence,12500);
  assert.equal(budget.lines.find(line=>line.id===sponsor)?.chapterId,'ucl');
  assert.equal(budget.lines.find(line=>line.category==='chapter_spending')?.amountPence,20000);
  assert.deepEqual(db.prepare('SELECT * FROM ledger_entries').all(),ledger);
  const html=renderBudgetPlan(ctx,budget);assert.match(html,/Income recipient for Sponsor contributions/);assert.match(html,/form="budget-plan"/);assert.doesNotMatch(html,/onclick=/);
});

test('a late validation failure rolls back every section and keeps the existing plan',()=>{
  const {db,ctx,form}=fixture();const budget=getBudget(db,'2026/27')!;
  addLine(db,budget.id,{chapterId:'ucl',category:'event',kind:'cost',amountPence:30000,description:'Event'});
  form['revision']=planRevision(getBudget(db,'2026/27')!);const before=getBudget(db,'2026/27');
  assert.throws(()=>saveBudgetPlan(ctx,form),/separate cost items/);
  assert.deepEqual(getBudget(db,'2026/27'),before);
});

test('stale forms cannot overwrite changes made in another session',()=>{
  const {db,ctx,form,cost}=fixture();updateLine(db,cost,{amountPence:15000});
  assert.throws(()=>saveBudgetPlan(ctx,form),/another session/);
  assert.equal(getBudget(db,'2026/27')!.lines.find(line=>line.id===cost)?.amountPence,15000);
});

test('spreadsheet formulas exclude unassigned sponsor income and neutralize formula-like descriptions',()=>{
  const {db,ctx,cost}=fixture();updateLine(db,cost,{description:'=HYPERLINK("bad") <&>'});
  const file=buildBudgetWorkbook(ctx,getBudget(db,'2026/27')!);const zip=unzipSync(file);const sheet=strFromU8(zip['xl/worksheets/sheet1.xml']!);
  assert.match(sheet,/t="inlineStr"><is><t xml:space="preserve">=HYPERLINK/);
  assert.match(sheet,/&lt;&amp;&gt;/);assert.match(sheet,/No — needs chapter/);
  assert.match(sheet,/<c r="I9"[^>]*><f>0<\/f><v>0<\/v>/);
  assert.match(sheet,/<c r="I19"[^>]*><f>SUM\(I15:I18\)<\/f><v>-100<\/v>/);
  assert.ok(zip['xl/worksheets/sheet2.xml']);
});

test('spreadsheet cash summary changes with the saved plan and contains both reference tabs',()=>{
  const {db,ctx,form}=fixture();saveBudgetPlan(ctx,form);
  const file=buildBudgetWorkbook(ctx,getBudget(db,'2026/27')!);const zip=unzipSync(file);const sheet=strFromU8(zip['xl/worksheets/sheet1.xml']!);
  assert.match(sheet,/<c r="I19"[^>]*><f>SUM\(I15:I18\)<\/f><v>-425<\/v>/);
  const closing=budgetPlanModel(ctx,getBudget(db,'2026/27')!).chapterClosing/100;
  assert.ok(sheet.includes(`<f>SUM(I7:I9)-I10</f><v>${closing}</v>`));
});

test('workbook retains complete forecast totals, readable long inputs and working print layout',()=>{
  const {db,ctx,form,cost}=fixture();
  form[`description.${cost}`]='Technology costs\nAnnual hosting and domain renewal assumptions';
  form['treasurerNote']='Line one\nLine two\nLine three\nLine four\nLine five\nLine six';
  saveBudgetPlan(ctx,form);
  const zip=unzipSync(buildBudgetWorkbook(ctx,getBudget(db,'2026/27')!));
  const sheet=strFromU8(zip['xl/worksheets/sheet1.xml']!);
  const reserves=strFromU8(zip['xl/worksheets/sheet2.xml']!);
  const opening=budgetPlanModel(ctx,getBudget(db,'2026/27')!).chapterOpening/100;
  assert.ok(new RegExp(`<c r="B\\d+"[^>]*><f>SUM\\(B\\d+:B\\d+\\)<\\/f><v>${opening}<\\/v>`).test(sheet));
  assert.match(sheet,/<c r="C\d+"[^>]*><f>SUM\(C\d+:C\d+\)<\/f><v>250<\/v>/);
  assert.match(sheet,/Opening cash at 1 August 2026/);
  assert.match(strFromU8(zip['xl/styles.xml']!),/£/);assert.match(sheet,/pane ySplit="4"/);
  for(const xml of [sheet,reserves])assert.match(xml,/pageSetUpPr fitToPage="1"/);
  assert.doesNotMatch(reserves,/Policy totals disagree|Trustees need to reconcile|<t[^>]*>Notes<\/t>/);
  assert.match(reserves,/Policy aim:/);
  const noteRow=sheet.match(/<row r="\d+" ht="([\d.]+)" customHeight="1">(?:(?!<\/row>)[^])*Line one\nLine two/);
  assert.ok(noteRow);assert.ok(Number(noteRow[1])>=104);
});

test('autosave retains unfinished inputs across reload without changing the published plan or ledger',()=>{
  const {db,ctx,form,cost}=fixture();const before=getBudget(db,'2026/27');const ledger=db.prepare('SELECT * FROM ledger_entries').all();
  form[`amount.${cost}`]='12.';
  const version=saveBudgetWorkspace(ctx,form);
  assert.equal(budgetWorkspace(ctx,'2026/27')?.version,version);
  assert.equal(budgetWorkspace(ctx,'2026/27')?.fields[`amount.${cost}`],'12.');
  const html=renderBudgetPlan(ctx,getBudget(db,'2026/27')!);
  assert.match(html,/value="12\."/);assert.match(html,/Draft saved — unpublished changes/);
  assert.equal((html.match(/>Publish changes<\/button>/g)||[]).length,1);
  assert.doesNotMatch(html,/Save budget changes|Set new funding and planned spending together/);
  assert.deepEqual(getBudget(db,'2026/27'),before);assert.deepEqual(db.prepare('SELECT * FROM ledger_entries').all(),ledger);
  assert.doesNotMatch(renderBudgetPlan({...ctx,role:'president'},getBudget(db,'2026/27')!),/value="12\."/);
});

test('one publish applies the saved plan atomically and removes its workspace',()=>{
  const {db,ctx,form,cost}=fixture();form['workspaceRevision']=saveBudgetWorkspace(ctx,form);
  publishBudgetPlan(ctx,form);
  assert.equal(budgetWorkspace(ctx,'2026/27'),undefined);
  assert.equal(getBudget(db,'2026/27')!.lines.find(l=>l.id===cost)?.amountPence,12500);
});

test('conflicting sessions cannot overwrite saved drafts, and failed publication retains the workspace',()=>{
  const {db,ctx,form,cost}=fixture();const old={...form};const version=saveBudgetWorkspace(ctx,form);
  assert.throws(()=>saveBudgetWorkspace(ctx,old),/Another session/);
  assert.throws(()=>publishBudgetPlan(ctx,old),/Another session/);
  form['workspaceRevision']=version;form[`amount.${cost}`]='invalid';
  form['workspaceRevision']=saveBudgetWorkspace(ctx,form);
  assert.throws(()=>publishBudgetPlan(ctx,form));assert.ok(budgetWorkspace(ctx,'2026/27'));
  updateLine(db,cost,{amountPence:15000});
  assert.throws(()=>publishBudgetPlan(ctx,form),/another session/);
  assert.throws(()=>saveBudgetWorkspace(ctx,form),/published plan changed/);
  assert.equal(getBudget(db,'2026/27')!.lines.find(l=>l.id===cost)?.amountPence,15000);
});


test('revert discards only the matching working draft and keeps the published plan',()=>{
  const {db,ctx,form}=fixture();const before=getBudget(db,'2026/27');form['workspaceRevision']=saveBudgetWorkspace(ctx,form);
  assert.throws(()=>revertBudgetWorkspace(ctx,{...form,workspaceRevision:'old'}),/Another session/);
  revertBudgetWorkspace(ctx,form);assert.equal(budgetWorkspace(ctx,'2026/27'),undefined);assert.deepEqual(getBudget(db,'2026/27'),before);
});

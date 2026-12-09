import { createHash, randomUUID } from "node:crypto";
import type { Ctx } from "../server.ts";
import { esc, money, table, banner } from "../html.ts";
import { historicalFundBalances } from '../../domain/historical-balances.ts';
import { financialYearStart } from "../../core/dates.ts";
import { parsePounds } from "../../core/money.ts";
import { transact } from "../../db/index.ts";
import { listChapterRecords, chapterNameFromDb } from "../../domain/chapters.ts";
import { chapterBalances } from "../../domain/balances.ts";
import { addLine, updateLine, getBudget, budgetPlanByScope, budgetNarrative, saveBudgetNarrative, setChapterAllocations, type BudgetWithLines } from "../../domain/budget.ts";

export function planRevision(budget: BudgetWithLines): string {
  return createHash("sha256").update(JSON.stringify([budget.status, budget.lines, budgetNarrative(budget)])).digest("hex");
}

type Workspace = {baseRevision:string; version:string; fields:Record<string,string>};
const workspaceKey=(year:string)=>`budget.workspace.${year}`;

export function budgetWorkspace(ctx:Pick<Ctx,'db'>,year:string):Workspace|undefined {
  const row=ctx.db.prepare('SELECT value FROM settings WHERE key=?').get(workspaceKey(year)) as {value:string}|undefined;
  return row?JSON.parse(row.value) as Workspace:undefined;
}

export function requirePublishedWorkspace(ctx:Pick<Ctx,'db'>,year:string):void {
  if(budgetWorkspace(ctx,year))throw new Error('Publish your saved draft changes before adding items or recording approval.');
}

export function revertBudgetWorkspace(ctx:Ctx,form:Record<string,string>):void {
  const year=form['financialYear']??'';
  const existing=budgetWorkspace(ctx,year);
  if(!getBudget(ctx.db,year)||!existing)throw new Error('No saved working draft exists. Reload the page.');
  if(form['workspaceRevision']!==existing.version)throw new Error('Another session changed this draft. Reload before reverting.');
  ctx.db.prepare('DELETE FROM settings WHERE key=?').run(workspaceKey(year));
}

export function saveBudgetWorkspace(ctx:Ctx,form:Record<string,string>):string {
  return transact(ctx.db,()=>{
    const year=form['financialYear']??'';
    const budget=getBudget(ctx.db,year);
    if(!budget||budget.status!=='draft')throw new Error('Only a draft budget can be edited.');
    if(form['revision']!==planRevision(budget))throw new Error('The published plan changed. Reload before editing; your saved draft is retained.');
    const existing=budgetWorkspace(ctx,year);
    if((form['workspaceRevision']??'')!==(existing?.version??''))throw new Error('Another session changed this draft. Reload before editing.');
    const fields:Record<string,string>={financialYear:year,revision:form['revision']!};
    for(const [key,value] of Object.entries(form)) {
      if(!/^(amount\.\d+|description\.\d+|chapter\.\d+|allocation\.[a-z0-9_-]+|forecast\.[a-z0-9_-]+|surplus|priorities|assumptions|risks|treasurerNote)$/.test(key))continue;
      if(value.length>4000)throw new Error('A budget field is too long.');
      fields[key]=value;
    }
    const version=randomUUID();
    const workspace:Workspace={baseRevision:form['revision']!,version,fields};
    ctx.db.prepare(`INSERT INTO settings (key,value,kind,label,help,updated_at) VALUES (?,?,'text','Budget working draft','',?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`).run(workspaceKey(year),JSON.stringify(workspace),new Date().toISOString());
    return version;
  });
}

export function publishBudgetPlan(ctx:Ctx,form:Record<string,string>):void {
  transact(ctx.db,()=>{
    const year=form['financialYear']??'';
    const workspace=budgetWorkspace(ctx,year);
    if((form['workspaceRevision']??'')!==(workspace?.version??''))throw new Error('Another session changed this draft. Reload before publishing.');
    saveBudgetPlan(ctx,form);
    ctx.db.prepare('DELETE FROM settings WHERE key=?').run(workspaceKey(year));
  });
}

export function budgetPlanModel(ctx: Pick<Ctx, "db">, budget: BudgetWithLines) {
  const start = financialYearStart(budget.financialYear);
  const historical = historicalFundBalances(ctx.db,start);
  const openings = new Map<string,number>();
  for (const row of historical) if (row.fund==='unrestricted'||row.fund==='chapter_restricted') openings.set(row.chapterId,(openings.get(row.chapterId)??0)+row.amount);
  const balances = new Map<string, number>();
  for (const row of chapterBalances(ctx.db)) if (row.fund === "unrestricted" || row.fund === "chapter_restricted") balances.set(row.chapterId, (balances.get(row.chapterId) ?? 0) + row.balancePence);
  const previousStart = `${Number(budget.financialYear.slice(0,4))-1}-08-01`;
  const previousEnd = `${budget.financialYear.slice(0,4)}-07-31`;
  const prior = new Map((ctx.db.prepare(`SELECT chapter_id AS chapterId, CAST(ABS(SUM(amount_pence)) AS INTEGER) AS amount FROM ledger_entries WHERE kind='external' AND amount_pence<0 AND fund IN ('unrestricted','chapter_restricted') AND entry_date BETWEEN ? AND ? GROUP BY chapter_id`).all(previousStart,previousEnd) as Array<{chapterId:string;amount:number}>).map(row=>[row.chapterId,row.amount]));
  const scopes = budgetPlanByScope(budget);
  const chapters = listChapterRecords(ctx.db,{includeClosed:true}).filter(chapter=>!chapter.isNational).map(chapter=>{
    const lines=budget.lines.filter(line=>line.chapterId===chapter.id);
    const savedOpening=lines.filter(line=>line.kind==='carry_forward').reduce((sum,line)=>sum+line.amountPence,0);
    const opening=budget.financialYear==='2025/26'?savedOpening:(openings.get(chapter.id)??0);
    const scope=scopes.find(row=>row.chapterId===chapter.id);
    const funding=lines.filter(line=>line.kind==='allocation'&&line.category==='chapter_funding').reduce((sum,line)=>sum+line.amountPence,0);
    const spending=scope?.plannedCostsPence??0;
    const income=scope?.expectedIncomePence??0;
    const otherAuthority=(scope?.plannedAllocationsPence??0)-funding;
    return {chapter,opening,current:balances.get(chapter.id)??0,priorSpend:prior.get(chapter.id)??0,funding,spending,income,otherAuthority,closing:opening+funding+income-spending-otherAuthority};
  });
  const national=scopes.find(row=>row.chapterId==='national');
  const nationalOpening=historical.filter(row=>row.chapterId==='national'&&row.fund==='unrestricted').reduce((sum,row)=>sum+row.amount,0);
  const nationalCurrent=chapterBalances(ctx.db).filter(row=>row.chapterId==='national'&&row.fund==='unrestricted').reduce((sum,row)=>sum+row.balancePence,0);
  const funding=chapters.reduce((sum,row)=>sum+row.funding,0);
  const nationalCosts=budget.lines.filter(line=>line.kind==='cost'&&(!line.chapterId||line.chapterId==='national'));
  const incomeLines=budget.lines.filter(line=>line.kind==='income');
  const discretionary=budget.lines.filter(line=>line.kind==='allocation'&&line.category==='surplus_fund'&&(!line.chapterId||line.chapterId==='national')).reduce((sum,line)=>sum+Math.abs(line.amountPence),0);
  const unassignedSponsors=incomeLines.filter(line=>line.category==='sponsorship_income'&&(!line.chapterId||line.chapterId==='national')).reduce((sum,line)=>sum+Math.abs(line.amountPence),0);
  const nationalClosing=nationalOpening-(national?.plannedCostsPence??0)-(national?.plannedAllocationsPence??0)-funding+(national?.expectedIncomePence??0);
  return {chapters,nationalOpening,nationalCurrent,nationalClosing,nationalCosts,incomeLines,discretionary,unassignedSponsors,chapterOpening:chapters.reduce((sum,row)=>sum+row.opening,0),chapterClosing:chapters.reduce((sum,row)=>sum+row.closing,0),funding};
}

const pounds=(pence:number)=>(pence/100).toFixed(2);

export function renderBudgetPlan(ctx:Ctx,budget:BudgetWithLines,pending?:Record<string,string>):string {
  const workspace=ctx.role==='treasurer'?budgetWorkspace(ctx,budget.financialYear):undefined;
  pending=pending??workspace?.fields;
  const model=budgetPlanModel(ctx,budget);
  const editable=budget.status==='draft'&&ctx.role==='treasurer';
  const value=(name:string,fallback:string)=>esc(pending?.[name]??fallback);
  const amount=(name:string,pence:number,label:string)=>editable?`<input form="budget-plan" name="${esc(name)}" aria-label="${esc(label)}" inputmode="decimal" value="${value(name,pounds(pence))}" required class="budget-amount">`:money(pence);
  const description=(id:number,text:string)=>editable?`<input form="budget-plan" name="description.${id}" aria-label="Description for ${esc(text)}" value="${value(`description.${id}`,text)}">`:esc(text);
  const chapters=listChapterRecords(ctx.db,{includeClosed:false}).filter(row=>!row.isNational);
  const incomeRows=model.incomeLines.map(line=>{
    const selected=pending?.[`chapter.${line.id}`]??line.chapterId??'national';
    const area=editable?`<select form="budget-plan" name="chapter.${line.id}" aria-label="Income recipient for ${esc(line.description||line.category)}"><option value="national"${selected==='national'?' selected':''}>${line.category==='sponsorship_income'?'Choose a chapter':'National'}</option>${chapters.map(chapter=>`<option value="${esc(chapter.id)}"${selected===chapter.id?' selected':''}>${esc(chapter.name)}</option>`).join('')}</select>`:esc(chapterNameFromDb(ctx.db,line.chapterId??'national'));
    return [description(line.id,line.description||line.category),area,amount(`amount.${line.id}`,Math.abs(line.amountPence),`${line.description||line.category} expected income in pounds`)];
  });
  const note=budgetNarrative(budget);
  return `<nav class="budget-section-nav" aria-label="Budget sections"><a href="#chapter-plan">Chapters</a><a href="#national-plan">National costs</a><a href="#income-plan">Income</a><a href="#trustee-context">Trustee notes</a><a href="#trustee-decision">Approval</a></nav>
    ${editable?`<form id="budget-plan" data-unsaved="false" data-unpublished="${workspace?'true':'false'}" method="post" action="/budget/plan"><input type="hidden" name="financialYear" value="${esc(budget.financialYear)}"><input type="hidden" name="revision" value="${workspace?.baseRevision??planRevision(budget)}"><input type="hidden" name="workspaceRevision" value="${esc(workspace?.version??'')}"></form><div class="budget-save-bar"><button form="budget-plan" type="submit">Publish changes</button><span id="budget-save-status" role="status">${workspace?'Draft saved — unpublished changes':'All changes published'}</span></div>`:''}
    ${editable?`<form id="budget-revert" method="post" action="/budget/draft/revert"${workspace?'':' hidden'}><input type="hidden" name="financialYear" value="${esc(budget.financialYear)}"><input type="hidden" name="workspaceRevision" value="${esc(workspace?.version??'')}"><button type="submit" class="secondary">Revert unpublished edits</button><span class="muted">Restores the published plan.</span></form>`:''}
    ${model.unassignedSponsors?banner('warn',`<p><strong>${money(model.unassignedSponsors)} sponsorship needs a chapter.</strong> Choose its chapter under <a href="#income-plan">Expected income</a>. It is excluded from the cash forecast until assigned.</p>`):''}
    <section class="budget-cash"><h2>Published cash forecast</h2><p>Uses the published plan. Publish changes to update these figures. Starts with cash on 1 August and applies the full-year plan. Current National cash is ${money(model.nationalCurrent)}.</p>${table(['Operating funds','Opening on 1 August','Planned year-end cash'],[['National unrestricted',money(model.nationalOpening),`<strong data-national-closing>${money(model.nationalClosing)}</strong>`],['Chapters',money(model.chapterOpening),`<strong data-chapter-total>${money(model.chapterClosing)}</strong>`],['Total operating funds',money(model.nationalOpening+model.chapterOpening),`<strong data-raise-total>${money(model.nationalClosing+model.chapterClosing)}</strong>`]])}<p class="muted">Chapter funding transfers cash from National to chapters. Designated funds and liabilities are outside this forecast.</p></section>
    <section id="chapter-plan"><div class="section-head"><h2>Chapter plans</h2><a href="/spending?year=${encodeURIComponent(`${Number(budget.financialYear.slice(0,4))-1}/${budget.financialYear.slice(2,4)}`)}">View last year’s spending</a></div>${table(['Chapter','Cash now','Spent last year','Opening cash','New funding (£)','Income','Planned spend (£)','Year-end cash'],model.chapters.map(row=>[
      `<strong>${esc(row.chapter.name)}</strong><small>${esc(row.chapter.status)}</small>`,money(row.current),money(row.priorSpend),money(row.opening),row.chapter.status==='closed'?money(row.funding):amount(`allocation.${row.chapter.id}`,row.funding,`${row.chapter.name} new funding in pounds`),money(row.income),row.chapter.status==='closed'?money(row.spending):amount(`forecast.${row.chapter.id}`,row.spending,`${row.chapter.name} planned spending in pounds`),`<strong data-chapter-closing="${esc(row.chapter.id)}">${money(row.closing)}</strong>`]))}</section>
    <section id="national-plan" class="budget-national"><h2>National spending plan</h2><p>Edit each cost and its annual spending limit. Zero means no spending is planned.</p>${table(['Cost','Planned (£)'],model.nationalCosts.map(line=>[description(line.id,line.description||line.category),amount(`amount.${line.id}`,Math.abs(line.amountPence),`${line.description||line.category} planned amount in pounds`)]))}<h3>Discretionary opportunities</h3><p>Annual authority for ad hoc opportunities. Unused authority lapses at year end.</p><label for="plan-surplus">Amount (£)</label>${editable?`<input id="plan-surplus" form="budget-plan" name="surplus" inputmode="decimal" value="${value('surplus',pounds(model.discretionary))}" required class="budget-amount">`:money(model.discretionary)}</section>
    <section id="income-plan"><h2>Expected income</h2><p>Assign sponsor contributions to a chapter. These are forecasts; actual receipts are recorded separately.</p>${table(['Income source','Recipient','Expected (£)'],incomeRows)}</section>
    <section id="trustee-context" class="budget-narrative"><h2>Context for trustees</h2>${([['priorities','Priorities and planned activity'],['assumptions','Income and cost assumptions'],['risks','Risks and decisions still needed'],['treasurerNote',"Treasurer’s note"]] as const).map(([key,label])=>`<label for="plan-${key}">${esc(label)}</label>${editable?`<textarea id="plan-${key}" form="budget-plan" name="${key}" rows="3" maxlength="4000">${value(key,note[key])}</textarea>`:`<p>${esc(note[key]||'Not recorded')}</p>`}`).join('')}</section>
    ${editable?`<noscript><p>Publish changes saves every edited section. Automatic draft saving requires JavaScript.</p></noscript>`:''}
    <script type="module" src="/assets/budget-plan.js?v=autosave-1"></script>`;
}

export function saveBudgetPlan(ctx:Ctx,form:Record<string,string>):void {
  const year=form['financialYear']??'';
  const budget=getBudget(ctx.db,year);
  if(!budget||budget.status!=='draft')throw new Error('Only a draft budget can be edited.');
  if(form['revision']!==planRevision(budget))throw new Error('This budget changed in another session. Reload the page before saving to avoid overwriting those changes.');
  const readAmount=(key:string,label:string)=>{if(form[key]===undefined)throw new Error(`Missing ${label}. Reload the page and try again.`);const amount=parsePounds(form[key]!.trim());if(amount<0)throw new Error(`${label} must be zero or a positive amount.`);return amount;};
  const changes=budget.lines.filter(line=>line.kind==='income'||line.kind==='cost'&&(!line.chapterId||line.chapterId==='national')).map(line=>{
    const amountPence=readAmount(`amount.${line.id}`,line.description||line.category);
    const description=(form[`description.${line.id}`]??line.description).trim();
    if(!description)throw new Error('Each budget item needs a description.');
    const chapterId=line.kind==='income'?(form[`chapter.${line.id}`]??line.chapterId??'national'):'national';
    return {line,amountPence,description,chapterId};
  });
  const chapters=listChapterRecords(ctx.db,{includeClosed:false}).filter(row=>!row.isNational);
  const allocations:Record<string,number>={};
  const forecasts=chapters.map(chapter=>{allocations[chapter.id]=readAmount(`allocation.${chapter.id}`,`${chapter.name} funding`);return {chapter,amount:readAmount(`forecast.${chapter.id}`,`${chapter.name} planned spending`)};});
  const surplus=readAmount('surplus','Discretionary opportunities');
  transact(ctx.db,()=>{
    for(const change of changes) {
      // Preserve an existing unassigned legacy sponsor estimate while it is unchanged.
      if(change.chapterId==='national'&&change.line.category==='sponsorship_income'&&change.amountPence!==0) {
        if(change.amountPence!==change.line.amountPence||change.chapterId!==(change.line.chapterId??'national'))throw new Error('Choose a chapter for sponsor income before changing its amount.');
        updateLine(ctx.db,change.line.id,{description:change.description},ctx.actor);
      } else updateLine(ctx.db,change.line.id,{amountPence:change.amountPence,description:change.description,chapterId:change.chapterId},ctx.actor);
    }
    setChapterAllocations(ctx.db,year,allocations,ctx.actor??'Treasurer');
    for(const {chapter,amount} of forecasts) {
      const costs=budget.lines.filter(line=>line.kind==='cost'&&line.chapterId===chapter.id);
      const other=costs.filter(line=>line.category!=='chapter_spending').reduce((sum,line)=>sum+Math.abs(line.amountPence),0);
      if(amount<other)throw new Error(`${chapter.name} has ${money(other)} in separate cost items. Edit those items before reducing its spending below that amount.`);
      const lines=costs.filter(line=>line.category==='chapter_spending');
      if(lines.length>1)throw new Error(`${chapter.name} has multiple spending forecasts. Review its budget items before saving.`);
      if(lines[0])updateLine(ctx.db,lines[0].id,{amountPence:amount-other},ctx.actor);
      else if(amount>other)addLine(ctx.db,budget.id,{chapterId:chapter.id,kind:'cost',category:'chapter_spending',amountPence:amount-other,description:`${chapter.name} planned activity`},ctx.actor);
    }
    const discretionary=budget.lines.filter(line=>line.kind==='allocation'&&line.category==='surplus_fund'&&(!line.chapterId||line.chapterId==='national'));
    if(discretionary.length>1)throw new Error('Review duplicate discretionary items before saving.');
    if(discretionary[0])updateLine(ctx.db,discretionary[0].id,{amountPence:surplus},ctx.actor);
    else if(surplus>0)addLine(ctx.db,budget.id,{chapterId:'national',kind:'allocation',category:'surplus_fund',amountPence:surplus,description:'Annual discretionary opportunities'},ctx.actor);
    saveBudgetNarrative(ctx.db,year,{priorities:form['priorities']??'',assumptions:form['assumptions']??'',risks:form['risks']??'',treasurerNote:form['treasurerNote']??''},ctx.actor??'Treasurer');
  });
}

import { readFileSync } from 'node:fs';
import { SAMPLE_DATA_NOTICE } from "./sample-notice.ts";
import { zipSync, strToU8 } from 'fflate';
import type { Ctx } from '../web/server.ts';
import { budgetPlanModel } from '../web/pages/budget-plan.ts';
import { budgetNarrative, reservesPosition, type BudgetWithLines } from '../domain/budget.ts';
import { chapterNameFromDb } from '../domain/chapters.ts';

// Formatting is authored with Artifact Tool against the 2025/26 reference.
// Runtime fills the template's cells and cached formula values from the ledger.
const template=JSON.parse(readFileSync(new URL('./budget-workbook-template.json',import.meta.url),'utf8')) as {parts:Record<string,string>;budgetStyles:Record<string,string>;reserveStyles:Record<string,string>};
const xml=(text:string)=>text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g,'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
type Cell={value:string|number;style:string;formula?:string};
const textHeight=(text:string,characters:number)=>Math.max(24,text.split(/\r?\n/).reduce((lines,line)=>lines+Math.max(1,Math.ceil(line.length/characters)),0)*16+8);

function worksheet(cells:Map<string,Cell>,widths:number[],heights:Map<number,number>=new Map(),merges:string[]=[]):string {
  const rows=new Map<number,Array<[string,Cell]>>();
  for(const [address,cell] of cells){const row=Number(address.match(/\d+$/)![0]);const list=rows.get(row)??[];list.push([address,cell]);rows.set(row,list);}
  const data=[...rows].sort((a,b)=>a[0]-b[0]).map(([row,list])=>`<row r="${row}" ht="${heights.get(row)??24}" customHeight="1">${list.map(([address,cell])=>`<c r="${address}" s="${cell.style}"${typeof cell.value==='string'?' t="inlineStr"':''}>${cell.formula?`<f>${xml(cell.formula)}</f>`:''}${typeof cell.value==='number'?`<v>${cell.value}</v>`:`<is><t xml:space="preserve">${xml(cell.value)}</t></is>`}</c>`).join('')}</row>`).join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetPr><pageSetUpPr fitToPage="1"/></sheetPr><sheetViews><sheetView workbookViewId="0" showGridLines="0">${widths.length===9?'<pane ySplit="4" topLeftCell="A5" activePane="bottomLeft" state="frozen"/>':''}</sheetView></sheetViews><sheetFormatPr defaultRowHeight="24"/><cols>${widths.map((width,index)=>`<col min="${index+1}" max="${index+1}" width="${width}" customWidth="1"/>`).join('')}</cols><sheetData>${data}</sheetData>${merges.length?`<mergeCells count="${merges.length}">${merges.map(ref=>`<mergeCell ref="${ref}"/>`).join('')}</mergeCells>`:''}<pageMargins left="0.3" right="0.3" top="0.5" bottom="0.5" header="0.2" footer="0.2"/><pageSetup orientation="landscape" paperSize="9" fitToWidth="1" fitToHeight="0"/></worksheet>`;
}

export function buildBudgetWorkbook(ctx:Pick<Ctx,'db'>,budget:BudgetWithLines):Buffer {
  const model=budgetPlanModel(ctx,budget);
  const s=template.budgetStyles;
  const cells=new Map<string,Cell>();const heights=new Map<number,number>();const merges:string[]=[];
  const put=(address:string,value:string|number,style=s['A5']!,formula?:string)=>{cells.set(address,{value,style,...(formula?{formula}: {})});if(typeof value==='string'&&!['A1','A2'].includes(address)){const r=Number(address.match(/\d+$/)![0]);const width=address.startsWith('H')?38:address.startsWith('A')?30:20;heights.set(r,Math.max(heights.get(r)??24,textHeight(value,width)));}};
  const amount=(address:string,pence:number,formula?:string,total=false)=>put(address,pence/100,total?s['B20']!:s['B5']!,formula);
  const band=(row:number,label:string,columns=5)=>{for(let col=0;col<columns;col++)put(`${String.fromCharCode(65+col)}${row}`,col===0?label:'',s['A3']!);};
  const total=(row:number,label:string)=>put(`A${row}`,label,s['A20']!);
  put('A1',`RAISE: A CELEBRATION OF GIVING BUDGET PROPOSAL ${budget.financialYear}`,s['A1']!);
  put('A2',`${SAMPLE_DATA_NOTICE} · ${budget.status.toUpperCase()} · Exported ${new Date().toISOString().slice(0,10)} · Published plan · Opening cash at 1 August ${budget.financialYear.split('/')[0]}`,s['A2']!);
  merges.push('A1:I1','A2:I2');heights.set(1,30);
  band(3,'CHAPTER COSTS');
  ['Chapter','Opening cash','National funding','Available funds','Status'].forEach((label,col)=>put(`${String.fromCharCode(65+col)}4`,label,s['H6']!));
  let row=5;
  for(const chapter of model.chapters){put(`A${row}`,chapter.chapter.name);amount(`B${row}`,chapter.opening);amount(`C${row}`,chapter.funding);amount(`D${row}`,chapter.opening+chapter.funding,`SUM(B${row}:C${row})`);put(`E${row}`,chapter.chapter.status);heights.set(row,Math.max(24,Math.ceil(chapter.chapter.name.length/28)*16));row++;}
  const chapterTotal=row;total(row,'Chapter totals');amount(`B${row}`,model.chapterOpening,`SUM(B5:B${row-1})`,true);amount(`C${row}`,model.funding,`SUM(C5:C${row-1})`,true);amount(`D${row}`,model.chapterOpening+model.funding,`SUM(B${row}:C${row})`,true);
  row+=3;band(row,'NATIONAL COSTS');row++;put(`A${row}`,'Item',s['H6']!);put(`B${row}`,'Amount',s['H6']!);row++;const costStart=row;
  for(const line of model.nationalCosts){const label=line.description||line.category;put(`A${row}`,label,s['E5']!);heights.set(row,textHeight(label,30));amount(`B${row}`,Math.abs(line.amountPence));row++;}
  put(`A${row}`,'Discretionary opportunities');amount(`B${row}`,model.discretionary);row++;
  const nationalScope=budget.lines.filter(line=>line.kind==='allocation'&&line.category!=='surplus_fund'&&(!line.chapterId||line.chapterId==='national')).reduce((sum,line)=>sum+Math.abs(line.amountPence),0);
  if(nationalScope){put(`A${row}`,'Other National authority');amount(`B${row}`,nationalScope);row++;}
  const costTotal=row;const costPence=model.nationalCosts.reduce((sum,line)=>sum+Math.abs(line.amountPence),0)+model.discretionary+nationalScope;total(row,'Total National costs');amount(`B${row}`,costPence,`SUM(B${costStart}:B${row-1})`,true);
  row+=3;band(row,'EXPECTED INCOME');row++;['Source','Amount','Recipient','Included in forecast'].forEach((label,col)=>put(`${String.fromCharCode(65+col)}${row}`,label,s['H6']!));row++;const incomeStart=row;
  const chapterIncomeRows:number[]=[];const nationalIncomeRows:number[]=[];const incomeByChapter=new Map<string,number[]>();
  for(const line of model.incomeLines){const unassigned=line.category==='sponsorship_income'&&(!line.chapterId||line.chapterId==='national');const label=line.description||line.category;const recipient=unassigned?'Choose a chapter':chapterNameFromDb(ctx.db,line.chapterId??'national');put(`A${row}`,label);amount(`B${row}`,Math.abs(line.amountPence));put(`C${row}`,recipient);put(`D${row}`,unassigned?'No — needs chapter':'Yes');heights.set(row,Math.max(32,Math.ceil(label.length/28)*16,Math.ceil(recipient.length/20)*16));if(!unassigned){(!line.chapterId||line.chapterId==='national'?nationalIncomeRows:chapterIncomeRows).push(row);const rows=incomeByChapter.get(line.chapterId??'national')??[];rows.push(row);incomeByChapter.set(line.chapterId??'national',rows);}row++;}
  if(row===incomeStart){put(`A${row}`,'No income planned');amount(`B${row}`,0);row++;}
  const incomeFormula=(rows:number[])=>rows.length?`SUM(${rows.map(r=>`B${r}`).join(',')})`:'0';
  const chapterIncome=model.chapters.reduce((sum,chapter)=>sum+chapter.income,0);
  const nationalIncome=model.incomeLines.filter(line=>(!line.chapterId||line.chapterId==='national')&&line.category!=='sponsorship_income').reduce((sum,line)=>sum+Math.abs(line.amountPence),0);
  row+=2;band(row,'TREASURER’S NOTES');row++;
  const notes=budgetNarrative(budget);
  for(const [label,text] of [['Priorities and planned activity',notes.priorities],['Income and cost assumptions',notes.assumptions],['Risks and decisions still needed',notes.risks],["Treasurer’s note",notes.treasurerNote]]) {const chunks=(text||'Not recorded').match(/[\s\S]{1,600}/g)!;for(let index=0;index<chunks.length;index++){put(`A${row}`,index===0?label!:'',s['H6']!);put(`B${row}`,chunks[index]!,s['E5']!);merges.push(`B${row}:E${row}`);heights.set(row,Math.max(44,textHeight(label!,30),textHeight(chunks[index]!,80)));row++;}}
  row+=2;band(row,'CHAPTER SPENDING FORECAST',7);row++;['Chapter','Opening','New funding','Income','Planned spend','Other authority','Year-end cash'].forEach((label,col)=>put(`${String.fromCharCode(65+col)}${row}`,label,s['H6']!));row++;const forecastStart=row;
  for(const chapter of model.chapters){const source=5+model.chapters.indexOf(chapter);put(`A${row}`,chapter.chapter.name);amount(`B${row}`,chapter.opening,`B${source}`);amount(`C${row}`,chapter.funding,`C${source}`);amount(`D${row}`,chapter.income,incomeFormula(incomeByChapter.get(chapter.chapter.id)??[]));amount(`E${row}`,chapter.spending);amount(`F${row}`,chapter.otherAuthority);amount(`G${row}`,chapter.closing,`SUM(B${row}:D${row})-SUM(E${row}:F${row})`);row++;}
  const forecastTotal=row;total(row,'Total');for(const [col,key] of [['B','opening'],['C','funding'],['D','income'],['E','spending'],['F','otherAuthority'],['G','closing']] as const)amount(`${col}${row}`,model.chapters.reduce((sum,chapter)=>sum+chapter[key],0),`SUM(${col}${forecastStart}:${col}${row-1})`,true);
  const summary=(r:number,label:string,pence:number,formula?:string,isTotal=false)=>{put(`H${r}`,label,isTotal?s['H11']!:s['H7']!);amount(`I${r}`,pence,formula,isTotal);};
  put('H4','SUMMARY',s['A3']!);put('I4','',s['A3']!);put('H6','Chapter level',s['H6']!);
  summary(7,'Opening cash',model.chapterOpening,`B${chapterTotal}`);summary(8,'National funding',model.funding,`C${chapterTotal}`);summary(9,'Expected income',chapterIncome,incomeFormula(chapterIncomeRows));summary(10,'Planned spend and other authority',model.chapters.reduce((sum,c)=>sum+c.spending+c.otherAuthority,0),`SUM(E${forecastTotal}:F${forecastTotal})`);summary(11,'End of year chapter cash',model.chapterClosing,'SUM(I7:I9)-I10',true);summary(12,'Change',model.chapterClosing-model.chapterOpening,'I11-I7');
  put('H14','National level',s['H6']!);summary(15,'Opening unrestricted cash',model.nationalOpening);summary(16,'Transfers to chapters',-model.funding,`-C${chapterTotal}`);summary(17,'Costs and discretionary authority',-costPence,`-B${costTotal}`);summary(18,'Expected National income',nationalIncome,incomeFormula(nationalIncomeRows));summary(19,'End of year National cash',model.nationalClosing,'SUM(I15:I18)',true);summary(20,'Change',model.nationalClosing-model.nationalOpening,'I19-I15');
  put('H22','Raise total operating funds',s['H6']!);summary(23,'Opening cash',model.nationalOpening+model.chapterOpening,'I7+I15');summary(24,'End of year Raise cash',model.nationalClosing+model.chapterClosing,'I11+I19',true);summary(25,'Change',model.nationalClosing+model.chapterClosing-model.nationalOpening-model.chapterOpening,'I24-I23');
  put('H27',model.unassignedSponsors?`£${(model.unassignedSponsors/100).toFixed(2)} sponsorship excluded until assigned.`:'All sponsor income assigned.',s['E5']!);heights.set(27,44);
  const reserve= new Map<string,Cell>();const rs=template.reserveStyles;const rput=(address:string,value:string|number,style=rs['A8']!,formula?:string)=>reserve.set(address,{value,style,...(formula?{formula}: {})});
  const position=reservesPosition(ctx.db);rput('A1','RAISE RESERVES POLICY',rs['A1']!);rput('A2',SAMPLE_DATA_NOTICE);rput('A3','Goal: ensure Raise is resilient to financial shocks.');rput('A4','Current National unrestricted cash');rput('B4',position.currentUnrestrictedPence/100,rs['B8']!);
  rput('A5','Policy aim: cover one year of admin and donation fees, plus 50% of chapter funding.',s['E5']!);
  ['Component','Target','Minimum'].forEach((label,col)=>rput(`${String.fromCharCode(65+col)}7`,label,rs['A7']!));let reserveRow=8;
  for(const component of position.components){rput(`A${reserveRow}`,component.label);rput(`B${reserveRow}`,component.targetPence/100,rs['B8']!);rput(`C${reserveRow}`,component.minimumPence/100,rs['B8']!);reserveRow++;}
  rput(`A${reserveRow}`,'Component sum',rs['A12']!);rput(`B${reserveRow}`,position.componentTargetTotalPence/100,rs['B12']!,`SUM(B8:B${reserveRow-1})`);rput(`C${reserveRow}`,position.componentMinimumTotalPence/100,rs['B12']!,`SUM(C8:C${reserveRow-1})`);reserveRow++;
  rput(`A${reserveRow}`,'Stated policy totals',rs['A12']!);rput(`B${reserveRow}`,position.statedTargetPence/100,rs['B12']!);rput(`C${reserveRow}`,position.statedMinimumPence/100,rs['B12']!);
  const parts:Record<string,Uint8Array>={};for(const [name,text] of Object.entries(template.parts))parts[name]=strToU8(text);
  parts['xl/worksheets/sheet1.xml']=strToU8(worksheet(cells,[35,18,22,22,26,20,22,42,20],heights,merges));parts['xl/worksheets/sheet2.xml']=strToU8(worksheet(reserve,[40,23,23],new Map([[1,30],[5,44]]),['A1:C1','A3:C3','A5:C5']));
  return Buffer.from(zipSync(parts,{level:6}));
}

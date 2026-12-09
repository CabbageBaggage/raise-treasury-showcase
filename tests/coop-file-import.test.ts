import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openMemoryDb, transact } from '../src/db/index.ts';
import { parseCoopExport } from '../src/bank/coop-text.ts';
import { importCoopCsv, matchImportedRequests } from '../src/bank/import.ts';
import { CHAPTERS } from '../src/domain/chapters.ts';
import { seedSettings } from '../src/domain/settings.ts';
import { submitRequest, startReview, approve, markPaid, getRequest } from '../src/domain/requests.ts';
import { Readable } from 'node:stream';
import { bankRoutes } from '../src/web/pages/bank.ts';
import type { Ctx } from '../src/web/server.ts';

const headings=['Transaction date','Bank reference','Customer reference','Type of payment','Credit amount','Debit amount','Balance'];
const widths=[22,30,30,25,22,25,25];
const line=(fields:string[])=>fields.map((f,i)=>f.padEnd(widths[i]!)).join('');
const txt=(rows:string[][])=>['View Mini Statement','Account number: PRIVATE-ACCOUNT',line(headings),' (GBP)',...rows.map(line)].join('\r\n');
const csv=(rows:string[])=>['Transaction date,Bank reference,Type of payment,Customer reference,Amount (GBP)',...rows].join('\n');
const debit=['30/09/2026','Test Payee','TEST REF','Standing Order','','-50.00','100.00'];
function setup(){
 const db=openMemoryDb();
 for(const c of CHAPTERS) db.prepare('INSERT INTO chapters (id,name,aliases,status,is_national,notes) VALUES (?,?,?,?,?,?)').run(c.id,c.name,c.aliases.join(', '),c.status,c.isNational?1:0,c.notes??'');
 seedSettings(db); return db;
}
function paid(db:ReturnType<typeof setup>, reference='TEST REF',date='2026-09-30'){
 const r=submitRequest(db,{chapterId:'durham',requesterName:'Test Member',requesterEmail:'member@example.com',amountPence:5000,purpose:'Supplies'});
 startReview(db,r.id,'Test Treasurer'); approve(db,r.id,'Test Treasurer'); markPaid(db,r.id,'Test Treasurer',date,reference); return r.id;
}
test('TXT preserves integer amounts, references and cross-format duplicate identity without account metadata',()=>{
 const a=parseCoopExport(txt([debit]));
 const b=parseCoopExport(csv(['30/09/2026,TEST REF,Standing Order,Test Payee,-50.00']));
 assert.equal(a.transactions[0]!.amountPence,-5000);
 assert.equal(a.transactions[0]!.dedupeKey,b.transactions[0]!.dedupeKey);
 assert.equal(JSON.stringify(a).includes('PRIVATE-ACCOUNT'),false);
 const db=setup(); try {
  assert.equal(importCoopCsv(db,txt([debit]),'statement.txt').inserted,1);
  assert.equal(importCoopCsv(db,txt([debit]),'statement.txt').inserted,0);
  assert.equal(importCoopCsv(db,csv(['30/09/2026,TEST REF,Standing Order,Test Payee,-50.00']),'statement.csv').inserted,0);
 } finally {db.close();}
});
test('TXT checks running balances and rejects invalid signs or incomplete rows',()=>{
 const older=['29/09/2026','Other Payee','OTHER','Standing Order','','-10.00','150.00'];
 assert.equal(parseCoopExport(txt([debit,older])).transactions.length,2);
 assert.throws(()=>parseCoopExport(txt([debit,[...older.slice(0,6),'149.99']])),/reconcile/);
 assert.throws(()=>parseCoopExport(txt([[...debit.slice(0,5),'50.00','100.00']])),/sign/);
 assert.throws(()=>parseCoopExport(txt([debit])+'\nUnexpected footer'),/unexpected text/);
});
test('old history is excluded and a failed import transaction saves nothing',()=>{
 const db=setup(); try {
  db.prepare("UPDATE settings SET value='2025-08-01' WHERE key='opening.date'").run();
  const r=importCoopCsv(db,csv(['31/07/2025,OLD,Standing Order,Payee,-50.00','01/08/2025,NEW,Standing Order,Payee,-50.00']),'history.csv');
  assert.equal(r.beforeOpening,1); assert.equal(r.inserted,1); assert.equal(r.alreadyPresent,0);
  assert.throws(()=>transact(db,()=>{importCoopCsv(db,txt([debit]),'statement.txt'); throw Error('abort');}),/abort/);
  assert.equal((db.prepare('SELECT count(*) AS n FROM bank_transactions').get() as {n:number}).n,1);
 } finally {db.close();}
});
test('a unique exact paid request is matched and posted only once',()=>{
 const db=setup(); try {
  const id=paid(db,' test   ref ');
  const r=importCoopCsv(db,txt([debit]),'statement.txt');
  assert.equal(matchImportedRequests(db,r.parsed,'Test Treasurer'),1);
  assert.equal(getRequest(db,id)!.status,'bank_matched');
  assert.equal(matchImportedRequests(db,r.parsed,'Test Treasurer'),0);
  assert.equal((db.prepare('SELECT SUM(amount_pence) AS n FROM ledger_entries').get() as {n:number}).n,-5000);
 } finally {db.close();}
});
test('ambiguous requests and mismatched dates or references remain unposted',()=>{
 for(const mode of ['ambiguous','date','reference','duplicate-bank','existing-bank']){
  const db=setup(); try {
   const id=paid(db,mode==='reference'?'DIFFERENT':'TEST REF',mode==='date'?'2026-09-29':'2026-09-30');
   if(mode==='ambiguous') paid(db);
   const rows=['30/09/2026,TEST REF,Standing Order,Test Payee,-50.00'];
   if(mode==='duplicate-bank') rows.push(rows[0]!);
   if(mode==='existing-bank') importCoopCsv(db,csv([rows[0]!,rows[0]!]),'previous.csv');
   const r=importCoopCsv(db,csv(rows),'statement.csv');
   assert.equal(matchImportedRequests(db,r.parsed,'Test Treasurer'),0,mode);
   assert.equal(getRequest(db,id)!.status,'paid');
   assert.equal((db.prepare('SELECT count(*) AS n FROM ledger_entries WHERE bank_transaction_id IS NOT NULL').get() as {n:number}).n,0);
  } finally {db.close();}
 }
});

test('upload route validates CSRF and file type before saving, and supports both formats',async()=>{
 const route=bankRoutes.find(r=>r.method==='POST'&&r.path==='/bank/import')!;
 assert.equal(route.access,'treasurer');
 for(const scenario of ['csv','txt','preview','csrf','extension','binary']){
  const db=setup(); try {
   const filename=scenario==='extension'?'export.exe':scenario==='txt'?'export.txt':'export.csv';
   const content=scenario==='binary'?'\0binary':scenario==='txt'?txt([debit]):csv(['30/09/2026,TEST REF,Standing Order,Test Payee,-50.00']);
   const body=Buffer.from(`${scenario==='preview'?'--boundary\r\nContent-Disposition: form-data; name="preview"\r\n\r\n1\r\n':''}--boundary\r\nContent-Disposition: form-data; name="csrf"\r\n\r\n${scenario==='csrf'?'bad':'valid'}\r\n--boundary\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: text/plain\r\n\r\n${content}\r\n--boundary--\r\n`);
   let status=200; let output='';
   const req=Object.assign(Readable.from([body]),{headers:{'content-type':'multipart/form-data; boundary=boundary'}});
   const ctx={db,req,actor:'Test Treasurer',validateCsrf:(fields:Record<string,string>)=>{if(fields['csrf']!=='valid') throw Error('Invalid CSRF');},html:(html:string,code=200)=>{output=html;status=code;}} as unknown as Ctx;
   await route.handle(ctx);
   const valid=scenario==='csv'||scenario==='txt';
   assert.equal(status,valid||scenario==='preview'?200:400,scenario);
   assert.equal((db.prepare('SELECT count(*) AS n FROM bank_transactions').get() as {n:number}).n,valid?1:0,scenario);
   assert.match(output,valid?/1 new row\(s\) inserted/:scenario==='preview'?/Nothing was imported/:/Nothing was saved/);
   if(scenario==='preview') assert.equal((db.prepare('SELECT count(*) AS n FROM imports').get() as {n:number}).n,0);
  } finally {db.close();}
 }
});

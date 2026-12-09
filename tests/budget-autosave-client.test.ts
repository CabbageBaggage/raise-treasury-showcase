import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

function page(fetcher:(body:URLSearchParams)=>Promise<{ok:boolean;status:number;json:()=>Promise<unknown>}>) {
  const events:Record<string,(event:any)=>any>={};const windowEvents:Record<string,(event:any)=>any>={};
  let scheduled:(()=>Promise<void>)|undefined;
  const fields:Record<string,string>={financialYear:'2026/27',revision:'base','amount.1':'100.00',workspaceRevision:''};
  const status={textContent:''};let submitted=0;
  const plan={dataset:{unpublished:'false'},elements:{workspaceRevision:{get value(){return fields['workspaceRevision']!;},set value(v:string){fields['workspaceRevision']=v;}}},submit(){submitted++;}};
  const publish={disabled:false,focus(){}};
  const document={getElementById(id:string){return id==='budget-plan'?plan:id==='budget-save-status'?status:null;},querySelector(){return publish;},querySelectorAll(){return [];},addEventListener(name:string,fn:(event:any)=>any){events[name]=fn;}};
  class Data { [Symbol.iterator](){return Object.entries(fields)[Symbol.iterator]();} }
  runInNewContext(readFileSync('src/web/assets/budget-plan.js','utf8'),{document,window:{addEventListener(name:string,fn:(event:any)=>any){windowEvents[name]=fn;}},FormData:Data,URLSearchParams,fetch(_url:string,options:{body:URLSearchParams}){return fetcher(options.body);},setTimeout(fn:()=>Promise<void>){scheduled=fn;return 1;},clearTimeout(){}});
  const edit=(value:string)=>{fields['amount.1']=value;events['input']!({target:{form:plan,type:'text'}});};
  const submit=()=>events['submit']!({target:plan,preventDefault(){}}) as Promise<void>;
  return {fields,status,publish,edit,submit,flush:()=>scheduled!(),submitted:()=>submitted,windowEvents};
}
const response=(version:string)=>({ok:true,status:200,json:async()=>({version})});

test('publish waits for autosave, carries its revision and submits only once',async()=>{
  let finish!:(value:ReturnType<typeof response>)=>void;
  const p=page(async body=>{assert.equal(body.get('amount.1'),'125.00');return new Promise(resolve=>{finish=resolve;});});
  p.edit('125.00');const publishing=p.submit();assert.equal(p.submitted(),0);assert.equal(p.publish.disabled,true);
  finish(response('saved-1'));await publishing;
  assert.equal(p.fields['workspaceRevision'],'saved-1');assert.equal(p.submitted(),1);
  await p.submit();assert.equal(p.submitted(),1);
});

test('network failure retains edits, warns before leaving and prevents publication until retry succeeds',async()=>{
  let online=false;const p=page(async()=>{if(!online)throw new Error('Network unavailable');return response('saved-2');});
  p.edit('125.00');await p.submit();assert.equal(p.submitted(),0);assert.match(p.status.textContent,/Network unavailable/);assert.equal(p.publish.disabled,false);
  let warned=false;p.windowEvents['beforeunload']!({preventDefault(){warned=true;}});assert.equal(warned,true);
  online=true;await p.submit();assert.equal(p.submitted(),1);assert.equal(p.fields['workspaceRevision'],'saved-2');
});

test('typing during an in-flight save is saved next with the latest workspace revision',async()=>{
  const requests:Array<URLSearchParams>=[];let finish!:(value:ReturnType<typeof response>)=>void;
  const p=page(async body=>{requests.push(body);if(requests.length===1)return new Promise(resolve=>{finish=resolve;});return response('saved-2');});
  p.edit('125.00');const first=p.flush();p.edit('150.00');const second=p.flush();
  assert.equal(requests.length,1);finish(response('saved-1'));await first;await second;
  assert.equal(requests.length,2);assert.equal(requests[1]!.get('workspaceRevision'),'saved-1');assert.equal(requests[1]!.get('amount.1'),'150.00');
  assert.equal(p.fields['workspaceRevision'],'saved-2');assert.match(p.status.textContent,/Draft saved/);
});

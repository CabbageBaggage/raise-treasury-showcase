import type { Ctx, Route } from "../server.ts";
import { banner, esc, layout, money, table, TREASURER_NAV } from "../html.ts";
import { CASE_STATUS_LABELS, listChapterCases, updateChapterCaseStatus, type ChapterCaseKind, type ChapterCaseStatus } from "../../domain/chapter-cases.ts";

const STATUS_OPTIONS: Record<ChapterCaseKind, readonly ChapterCaseStatus[]> = {
  incoming_payment:["reviewing","waiting_for_payment","payment_received","more_information_needed","cancelled"],
  question:["in_progress","replied","closed"],
};

function page(ctx:Ctx,notice=""):void{const rows=listChapterCases(ctx.db).map(item=>{const chapter=ctx.db.prepare(`SELECT name FROM chapters WHERE id=?`).get(item.chapterId) as {name:string};return[esc(item.ref),esc(chapter.name),esc(item.kind==="incoming_payment"?"Money coming in":"Question"),esc(item.kind==="incoming_payment"?item.payerName:item.subject),item.expectedAmountPence===undefined?"":money(item.expectedAmountPence),`<span class="pill">${esc(CASE_STATUS_LABELS[item.status])}</span>`,`<form method="post" action="/money/submissions/${item.id}/status"><select name="status" aria-label="New status">${STATUS_OPTIONS[item.kind].map(status=>`<option value="${status}">${esc(CASE_STATUS_LABELS[status])}</option>`).join("")}</select><label>Reply or internal note</label><input name="note" maxlength="2000"><label><input type="checkbox" name="visibleToChapter" value="yes"> Show this reply to the chapter</label>${item.kind==="incoming_payment"?`<label>Incoming bank transaction ID (required for Payment received)</label><input name="bankTransactionId" inputmode="numeric">`:""}<button type="submit" class="secondary">Update</button></form>`];});ctx.html(layout({title:"Chapter submissions",nav:TREASURER_NAV,active:"/money",subtitle:"Incoming-payment notices and finance questions.",body:`${notice}${table(["Reference","Chapter","Type","From / subject","Amount","Status","Next step"],rows)}`}));}

export const caseRoutes:readonly Route[]=[
 {method:"GET",path:"/money/submissions",access:"treasurer",handle:ctx=>page(ctx)},
 {method:"POST",path:"/money/submissions/:id/status",access:"treasurer",async handle(ctx){const form=await ctx.form();try{const bank=(form["bankTransactionId"]??"").trim();updateChapterCaseStatus(ctx.db,Number(ctx.params["id"]),(form["status"]??"") as ChapterCaseStatus,ctx.actor??"",{note:form["note"]??"",visibleToChapter:form["visibleToChapter"]==="yes",...(bank===""?{}:{bankTransactionId:Number(bank)})});ctx.redirect("/money/submissions");}catch(error){page(ctx,banner("bad",`<p>${esc(error instanceof Error?error.message:String(error))}</p>`));}}},
];

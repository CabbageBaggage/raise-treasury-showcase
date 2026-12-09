import type { Db } from "../db/index.ts";
import { nowIso, transact } from "../db/index.ts";

export type ChapterCaseKind = "incoming_payment" | "question";
export type ChapterCaseStatus = "sent" | "reviewing" | "waiting_for_payment" | "payment_received" | "more_information_needed" | "cancelled" | "in_progress" | "replied" | "closed";

export const CASE_STATUS_LABELS: Record<ChapterCaseStatus, string> = {
  sent: "Sent", reviewing: "National team reviewing", waiting_for_payment: "Waiting for payment",
  payment_received: "Payment received", more_information_needed: "More information needed", cancelled: "Cancelled",
  in_progress: "In progress", replied: "Replied", closed: "Closed",
};

export type ChapterCase = {
  readonly id: number; readonly ref: string; readonly chapterId: string; readonly userId: number | undefined;
  readonly kind: ChapterCaseKind; readonly status: ChapterCaseStatus; readonly subject: string; readonly body: string;
  readonly payerName: string; readonly expectedAmountPence: number | undefined; readonly expectedDate: string | undefined;
  readonly purposeRestriction: string; readonly paymentReference: string; readonly note: string;
  readonly attachmentReceiptId: number | undefined; readonly bankTransactionId: number | undefined;
  readonly createdAt: string; readonly updatedAt: string;
};

export type ChapterCaseEvent = {
  readonly id: number; readonly caseId: number; readonly at: string; readonly actor: string;
  readonly fromStatus: string; readonly toStatus: string; readonly note: string;
  readonly visibleToChapter: boolean; readonly bankTransactionId: number | undefined;
};

type RawCase = { id:number; ref:string; chapterId:string; userId:number|null; kind:ChapterCaseKind; status:ChapterCaseStatus; subject:string; body:string; payerName:string; expectedAmountPence:number|null; expectedDate:string|null; purposeRestriction:string; paymentReference:string; note:string; attachmentReceiptId:number|null; bankTransactionId:number|null; createdAt:string; updatedAt:string };
const COLUMNS = `id, ref, chapter_id AS chapterId, submitted_by_user_id AS userId, kind, status, subject, body, payer_name AS payerName, expected_amount_pence AS expectedAmountPence, expected_date AS expectedDate, purpose_restriction AS purposeRestriction, payment_reference AS paymentReference, note, attachment_receipt_id AS attachmentReceiptId, bank_transaction_id AS bankTransactionId, created_at AS createdAt, updated_at AS updatedAt`;
function map(row: RawCase): ChapterCase { return { ...row, userId: row.userId ?? undefined, expectedAmountPence: row.expectedAmountPence ?? undefined, expectedDate: row.expectedDate ?? undefined, attachmentReceiptId: row.attachmentReceiptId ?? undefined, bankTransactionId: row.bankTransactionId ?? undefined }; }

export function listChapterCases(db: Db, filter: { chapterId?: string; kind?: ChapterCaseKind } = {}): ChapterCase[] {
  const clauses:string[]=[]; const params:string[]=[];
  if (filter.chapterId !== undefined) { clauses.push("chapter_id = ?"); params.push(filter.chapterId); }
  if (filter.kind !== undefined) { clauses.push("kind = ?"); params.push(filter.kind); }
  return (db.prepare(`SELECT ${COLUMNS} FROM chapter_cases ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY updated_at DESC, id DESC`).all(...params) as unknown as RawCase[]).map(map);
}

export function listChapterCaseEvents(db: Db, caseId: number, chapterVisibleOnly = false): ChapterCaseEvent[] {
  const rows = db.prepare(
    `SELECT id,case_id AS caseId,at,actor,from_status AS fromStatus,to_status AS toStatus,note,
            visible_to_chapter AS visibleToChapter,bank_transaction_id AS bankTransactionId
       FROM chapter_case_events WHERE case_id=?${chapterVisibleOnly ? " AND visible_to_chapter=1" : ""}
      ORDER BY id`,
  ).all(caseId) as unknown as Array<Omit<ChapterCaseEvent,"visibleToChapter"|"bankTransactionId"> & {visibleToChapter:number;bankTransactionId:number|null}>;
  return rows.map((row) => ({ ...row, visibleToChapter: row.visibleToChapter === 1, bankTransactionId: row.bankTransactionId ?? undefined }));
}

function nextRef(db: Db, kind: ChapterCaseKind): string {
  const prefix = kind === "incoming_payment" ? "IN" : "Q";
  const year = new Date().getUTCFullYear();
  const row = db.prepare(`SELECT COUNT(*) AS count FROM chapter_cases WHERE ref LIKE ?`).get(`${prefix}-${year}-%`) as { count:number };
  return `${prefix}-${year}-${String(row.count + 1).padStart(3,"0")}`;
}

export function submitChapterCase(db: Db, input: { chapterId:string; userId:number; kind:ChapterCaseKind; subject?:string; body?:string; payerName?:string; expectedAmountPence?:number; expectedDate?:string; purposeRestriction?:string; paymentReference?:string; note?:string; attachmentReceiptId?:number }): ChapterCase {
  if (input.kind === "incoming_payment" && (input.payerName ?? "").trim() === "") throw new Error("Enter the sponsor or payer name.");
  if (input.kind === "question" && (input.body ?? "").trim() === "") throw new Error("Enter your question or request.");
  if (input.expectedAmountPence !== undefined && input.expectedAmountPence <= 0) throw new Error("The expected amount must be greater than zero.");
  const at = nowIso(); const ref = nextRef(db,input.kind);
  const id = transact(db, () => {
    const result = db.prepare(`INSERT INTO chapter_cases (ref,chapter_id,submitted_by_user_id,kind,status,subject,body,payer_name,expected_amount_pence,expected_date,purpose_restriction,payment_reference,note,attachment_receipt_id,created_at,updated_at) VALUES (?,?,?,?, 'sent', ?,?,?,?,?,?,?,?,?,?,?)`).run(ref,input.chapterId,input.userId,input.kind,input.subject??"",input.body??"",input.payerName??"",input.expectedAmountPence??null,input.expectedDate??null,input.purposeRestriction??"",input.paymentReference??"",input.note??"",input.attachmentReceiptId??null,at,at);
    const caseId=Number(result.lastInsertRowid);
    db.prepare(`INSERT INTO chapter_case_events (case_id,at,actor,from_status,to_status,note) VALUES (?,?,?,'','sent','')`).run(caseId,at,`chapter-user:${input.userId}`);
    return caseId;
  });
  const row=db.prepare(`SELECT ${COLUMNS} FROM chapter_cases WHERE id=?`).get(id) as unknown as RawCase;
  return map(row);
}

export function updateChapterCaseStatus(
  db: Db,
  id:number,
  status:ChapterCaseStatus,
  actor:string,
  options: string | { readonly note?: string; readonly visibleToChapter?: boolean; readonly bankTransactionId?: number } = {},
): void {
  const row=db.prepare(`SELECT ${COLUMNS} FROM chapter_cases WHERE id=?`).get(id) as unknown as RawCase|undefined;
  if(row===undefined) throw new Error("No such chapter submission.");
  const allowed: Record<ChapterCaseKind, readonly ChapterCaseStatus[]> = { incoming_payment:["reviewing","waiting_for_payment","payment_received","more_information_needed","cancelled"], question:["in_progress","replied","closed"] };
  if(!allowed[row.kind].includes(status)) throw new Error("That status is not valid for this submission type.");
  const update = typeof options === "string" ? { note: options } : options;
  const note = (update.note ?? "").trim();
  if (update.visibleToChapter === true && note === "") throw new Error("A chapter-visible update needs a reply.");
  if (status === "payment_received") {
    if (update.bankTransactionId === undefined) throw new Error("Link the actual incoming bank transaction before marking payment received.");
    const bank = db.prepare("SELECT amount_pence AS amountPence FROM bank_transactions WHERE id=?")
      .get(update.bankTransactionId) as { amountPence: number } | undefined;
    if (bank === undefined || bank.amountPence <= 0) throw new Error("Choose an incoming bank transaction.");
    if (row.expectedAmountPence !== null && bank.amountPence !== row.expectedAmountPence) {
      throw new Error("The linked bank transaction does not match the expected amount.");
    }
  }
  const at=nowIso();
  transact(db,()=>{
    db.prepare(`UPDATE chapter_cases SET status=?,updated_at=?,bank_transaction_id=COALESCE(?,bank_transaction_id) WHERE id=?`)
      .run(status,at,update.bankTransactionId??null,id);
    db.prepare(`INSERT INTO chapter_case_events (case_id,at,actor,from_status,to_status,note,visible_to_chapter,bank_transaction_id) VALUES (?,?,?,?,?,?,?,?)`)
      .run(id,at,actor,row.status,status,note,update.visibleToChapter===true?1:0,update.bankTransactionId??null);
  });
}

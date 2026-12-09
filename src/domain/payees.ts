import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { Db } from "../db/index.ts";
import { nowIso } from "../db/index.ts";

/**
 * The encrypted payee store. Payee bank details are encrypted at rest, shown
 * only as a last-4 hint, and purged annually — so there is never a plaintext
 * spreadsheet of sort codes and account numbers to keep track of.
 *
 * Bank details are AES-256-GCM encrypted with a key that lives only in
 * `RAISE_PAYEE_KEY` (64 hex chars = 32 bytes), never in the database or the
 * repo. The blob stored in `payees.bank_details_encrypted` is
 * `iv (12 bytes) || authTag (16 bytes) || ciphertext`.
 *
 * If the key is not set, bank details are never written in any form — not
 * encrypted-badly, not plaintext, not at all. `upsertPayee` refuses the
 * whole call rather than silently dropping the bank details and continuing,
 * because a treasurer who thinks details were saved when they weren't is a
 * worse failure than a loud error.
 *
 * Decrypted details come back from exactly one function, `getBankDetails`,
 * called explicitly. Every list/lookup function below returns only a hint
 * (last 4 digits) — never plaintext, never in an export.
 */

const PAYEE_KEY_ENV = "RAISE_PAYEE_KEY";
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

export type BankDetails = {
  readonly accountName: string;
  readonly sortCode: string;
  readonly accountNumber: string;
};

export type Payee = {
  readonly id: number;
  readonly name: string;
  readonly email: string;
  readonly chapterId: string | undefined;
  readonly bankDetailsHint: string;
  readonly hasBankDetails: boolean;
  readonly createdAt: string;
  readonly purgeAfter: string | undefined;
  readonly ownerUserId: number | undefined;
  readonly updatedAt: string;
  readonly legalHold: boolean;
  readonly legalHoldReason: string;
};

export type UpsertPayeeInput = {
  readonly id?: number;
  readonly name: string;
  readonly email?: string;
  readonly chapterId?: string;
  /** Omit to leave existing bank details untouched on an update. */
  readonly bankDetails?: BankDetails;
  readonly purgeAfter?: string;
};

export type PayeeFilter = {
  readonly chapterId?: string;
  readonly ownerUserId?: number;
};

export type PaymentDestinationVersion = {
  readonly id: number;
  readonly payeeId: number;
  readonly ownerUserId: number;
  readonly accountName: string;
  readonly bankDetailsHint: string;
  readonly createdAt: string;
  readonly purgedAt: string | undefined;
  readonly legalHold: boolean;
};

export type BankDetailPurgeReport = {
  readonly profileIds: readonly number[];
  readonly destinationVersionIds: readonly number[];
};

// ----------------------------------------------------------------- crypto

function readPayeeKey(): Buffer | undefined {
  const raw = process.env[PAYEE_KEY_ENV];
  if (raw === undefined || raw.trim() === "") return undefined;
  const hex = raw.trim();
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error(
      `${PAYEE_KEY_ENV} must be exactly 64 hex characters (32 bytes, for AES-256-GCM); got ${hex.length} characters.`,
    );
  }
  return Buffer.from(hex, "hex");
}

/** Whether bank details can currently be encrypted or decrypted at all. */
export function hasPayeeKey(): boolean {
  return readPayeeKey() !== undefined;
}

export function encryptBankDetails(details: BankDetails): Buffer {
  const key = readPayeeKey();
  if (key === undefined) {
    throw new Error(
      `${PAYEE_KEY_ENV} is not set. Refusing to store bank details in any form — plaintext bank details are ` +
        `exactly what this store exists to end.`,
    );
  }

  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(details), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([iv, authTag, ciphertext]);
}

export function decryptBankDetails(blob: Uint8Array): BankDetails {
  const key = readPayeeKey();
  if (key === undefined) {
    throw new Error(`${PAYEE_KEY_ENV} is not set. Cannot decrypt bank details without it.`);
  }

  const buffer = Buffer.from(blob);
  if (buffer.length < IV_LENGTH + AUTH_TAG_LENGTH) {
    throw new Error("Bank details blob is too short to contain an iv and auth tag — it is not valid ciphertext.");
  }
  const iv = buffer.subarray(0, IV_LENGTH);
  const authTag = buffer.subarray(IV_LENGTH, IV_LENGTH + AUTH_TAG_LENGTH);
  const ciphertext = buffer.subarray(IV_LENGTH + AUTH_TAG_LENGTH);

  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(authTag);
  // Throws (auth tag mismatch) if the ciphertext, iv or tag has been tampered with.
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(plaintext.toString("utf8")) as BankDetails;
}

/** A safe-to-display fragment, e.g. "•••• 8505" — never enough to act on. */
export function payeeHint(details: BankDetails): string {
  const digits = details.accountNumber.replace(/\D/g, "");
  const last4 = digits.length > 4 ? digits.slice(-4) : digits;
  return last4 === "" ? "••••" : `•••• ${last4}`;
}

// ------------------------------------------------------------------- rows

type RawPayeeRow = {
  id: number;
  name: string;
  email: string;
  chapterId: string | null;
  bankDetailsHint: string;
  blob: Uint8Array | null;
  createdAt: string;
  purgeAfter: string | null;
  ownerUserId: number | null;
  updatedAt: string | null;
  legalHold: number;
  legalHoldReason: string;
};

const PAYEE_COLUMNS = `
  id, name, email, chapter_id AS chapterId, bank_details_hint AS bankDetailsHint,
  bank_details_encrypted AS blob, created_at AS createdAt, purge_after AS purgeAfter,
  owner_user_id AS ownerUserId, updated_at AS updatedAt, legal_hold AS legalHold,
  legal_hold_reason AS legalHoldReason
`;

function mapPayeeRow(row: RawPayeeRow): Payee {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    chapterId: row.chapterId ?? undefined,
    bankDetailsHint: row.bankDetailsHint,
    hasBankDetails: row.blob !== null,
    createdAt: row.createdAt,
    purgeAfter: row.purgeAfter ?? undefined,
    ownerUserId: row.ownerUserId ?? undefined,
    updatedAt: row.updatedAt ?? row.createdAt,
    legalHold: row.legalHold === 1,
    legalHoldReason: row.legalHoldReason,
  };
}

// ---------------------------------------------------------------- read API

export function getPayee(db: Db, id: number): Payee | undefined {
  const row = db.prepare(`SELECT ${PAYEE_COLUMNS} FROM payees WHERE id = ?`).get(id) as unknown as
    | RawPayeeRow
    | undefined;
  return row === undefined ? undefined : mapPayeeRow(row);
}

/** Never includes decrypted (or encrypted) bank details — hint only. */
export function listPayees(db: Db, filter: PayeeFilter = {}): Payee[] {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (filter.chapterId !== undefined) { clauses.push("chapter_id = ?"); params.push(filter.chapterId); }
  if (filter.ownerUserId !== undefined) { clauses.push("owner_user_id = ?"); params.push(filter.ownerUserId); }
  const where = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;
  const rows = db
    .prepare(`SELECT ${PAYEE_COLUMNS} FROM payees ${where} ORDER BY name`)
    .all(...params) as unknown as RawPayeeRow[];
  return rows.map(mapPayeeRow);
}

/** The signed-in person's one private payment profile. */
export function paymentProfileForUser(db: Db, userId: number): Payee | undefined {
  return listPayees(db, { ownerUserId: userId })[0];
}

export function normaliseBankDetails(details: BankDetails): BankDetails {
  const accountName = details.accountName.trim().replace(/\s+/g, " ");
  const sortDigits = details.sortCode.replace(/\D/g, "");
  const accountDigits = details.accountNumber.replace(/\D/g, "");
  if (accountName.length < 2 || accountName.length > 100) {
    throw new Error("Enter the account-holder name as it appears on the bank account.");
  }
  if (!/^\d{6}$/.test(sortDigits)) throw new Error("A UK sort code must contain exactly 6 digits.");
  if (!/^\d{8}$/.test(accountDigits)) throw new Error("A UK account number must contain exactly 8 digits.");
  return {
    accountName,
    sortCode: `${sortDigits.slice(0, 2)}-${sortDigits.slice(2, 4)}-${sortDigits.slice(4, 6)}`,
    accountNumber: accountDigits,
  };
}

/** Create or replace only the current signed-in user's profile. */
export function upsertPaymentProfile(
  db: Db,
  input: { readonly ownerUserId: number; readonly chapterId: string; readonly email: string; readonly details: BankDetails },
): number {
  const details = normaliseBankDetails(input.details);
  const encrypted = encryptBankDetails(details);
  const at = nowIso();
  const existing = paymentProfileForUser(db, input.ownerUserId);
  if (existing === undefined) {
    const result = db.prepare(
      `INSERT INTO payees
         (name,email,chapter_id,bank_details_encrypted,bank_details_hint,created_at,purge_after,
          owner_user_id,updated_at,legal_hold,legal_hold_reason)
       VALUES (?,?,?,?,?,?,NULL,?,?,0,'')`,
    ).run(details.accountName, input.email.trim().toLowerCase(), input.chapterId, encrypted, payeeHint(details), at, input.ownerUserId, at);
    return Number(result.lastInsertRowid);
  }
  db.prepare(
    `UPDATE payees
        SET name=?, email=?, chapter_id=?, bank_details_encrypted=?, bank_details_hint=?, updated_at=?,
            access_removed_at=NULL
      WHERE id=? AND owner_user_id=?`,
  ).run(details.accountName, input.email.trim().toLowerCase(), input.chapterId, encrypted, payeeHint(details), at, existing.id, input.ownerUserId);
  return existing.id;
}

/** Freeze the current destination for one submitted request. */
export function createPaymentDestinationVersion(db: Db, ownerUserId: number): number {
  const profile = paymentProfileForUser(db, ownerUserId);
  if (profile === undefined || !profile.hasBankDetails) {
    throw new Error("Add complete payment details before submitting a reimbursement.");
  }
  const details = getBankDetails(db, profile.id);
  const result = db.prepare(
    `INSERT INTO payment_destination_versions
       (payee_id,owner_user_id,account_name,bank_details_encrypted,bank_details_hint,created_at,legal_hold,legal_hold_reason)
     VALUES (?,?,?,?,?,?,0,'')`,
  ).run(profile.id, ownerUserId, details.accountName, encryptBankDetails(details), payeeHint(details), nowIso());
  return Number(result.lastInsertRowid);
}

export function getPaymentDestinationVersion(db: Db, id: number): PaymentDestinationVersion | undefined {
  const row = db.prepare(
    `SELECT id,payee_id AS payeeId,owner_user_id AS ownerUserId,account_name AS accountName,
            bank_details_hint AS bankDetailsHint,created_at AS createdAt,purged_at AS purgedAt,
            legal_hold AS legalHold
       FROM payment_destination_versions WHERE id=?`,
  ).get(id) as unknown as {
    id:number; payeeId:number; ownerUserId:number; accountName:string; bankDetailsHint:string;
    createdAt:string; purgedAt:string|null; legalHold:number;
  } | undefined;
  return row === undefined ? undefined : { ...row, purgedAt: row.purgedAt ?? undefined, legalHold: row.legalHold === 1 };
}

export function getPaymentDestinationBankDetails(db: Db, id: number): BankDetails {
  const row = db.prepare(
    "SELECT bank_details_encrypted AS blob FROM payment_destination_versions WHERE id=?",
  ).get(id) as unknown as { blob: Uint8Array | null } | undefined;
  if (row === undefined) throw new Error("No such payment destination.");
  if (row.blob === null) throw new Error("Complete bank details have been purged from this destination.");
  return decryptBankDetails(row.blob);
}

/** Compute the approved 90-day purge set. Nothing is deleted unless apply=true. */
export function purgeBankDetails(
  db: Db,
  input: { readonly before: string; readonly actor: string; readonly apply?: boolean },
): BankDetailPurgeReport {
  const profileIds = (db.prepare(
    `SELECT p.id
       FROM payees p
      WHERE p.owner_user_id IS NOT NULL AND p.bank_details_encrypted IS NOT NULL AND p.legal_hold=0
        AND p.access_removed_at IS NOT NULL AND date(p.access_removed_at,'+90 days') <= date(?)
        AND NOT EXISTS (
          SELECT 1 FROM payment_requests r
          JOIN payment_destination_versions v ON v.id=r.payment_destination_version_id
          WHERE v.payee_id=p.id AND r.status NOT IN ('bank_matched','rejected','cancelled')
        ) ORDER BY p.id`,
  ).all(input.before) as unknown as Array<{id:number}>).map((row)=>row.id);
  const destinationVersionIds = (db.prepare(
    `SELECT v.id
       FROM payment_destination_versions v
       JOIN payment_requests r ON r.payment_destination_version_id=v.id
      WHERE v.bank_details_encrypted IS NOT NULL AND v.legal_hold=0
        AND r.status IN ('bank_matched','rejected','cancelled')
        AND date(COALESCE(r.paid_on,substr(r.submitted_at,1,10)),'+90 days') <= date(?)
      ORDER BY v.id`,
  ).all(input.before) as unknown as Array<{id:number}>).map((row)=>row.id);
  if (input.apply === true) {
    for (const id of profileIds) {
      db.prepare("UPDATE payees SET bank_details_encrypted=NULL,bank_details_hint='',updated_at=? WHERE id=?").run(nowIso(), id);
    }
    for (const id of destinationVersionIds) {
      db.prepare("UPDATE payment_destination_versions SET bank_details_encrypted=NULL,purged_at=? WHERE id=?").run(nowIso(), id);
    }
  }
  db.prepare(
    `INSERT INTO bank_detail_purge_runs (run_at,actor,mode,profile_count,snapshot_count,detail)
     VALUES (?,?,?,?,?,?)`,
  ).run(nowIso(), input.actor, input.apply === true ? "apply" : "dry_run", profileIds.length, destinationVersionIds.length,
    `Cut-off ${input.before}; legal holds and open requests excluded.`);
  return { profileIds, destinationVersionIds };
}

/**
 * The one explicit door to plaintext bank details. Callers must go out of
 * their way to reach this — it is never wired into a list, a page render
 * loop, or an export.
 */
export function getBankDetails(db: Db, id: number): BankDetails {
  const row = db.prepare(`SELECT bank_details_encrypted AS blob FROM payees WHERE id = ?`).get(id) as unknown as
    | { blob: Uint8Array | null }
    | undefined;
  if (row === undefined) throw new Error(`No such payee ${id}.`);
  if (row.blob === null) throw new Error(`Payee ${id} has no bank details on file.`);
  return decryptBankDetails(row.blob);
}

// --------------------------------------------------------------- write API

export function upsertPayee(db: Db, input: UpsertPayeeInput): number {
  if (input.name.trim() === "") throw new Error("A payee needs a name.");

  let encrypted: Buffer | undefined;
  let hint: string | undefined;
  if (input.bankDetails !== undefined) {
    // Throws (and stores nothing) if RAISE_PAYEE_KEY is unset — see module doc.
    const details = normaliseBankDetails(input.bankDetails);
    encrypted = encryptBankDetails(details);
    hint = payeeHint(details);
  }

  if (input.id === undefined) {
    const result = db
      .prepare(
      `INSERT INTO payees (name, email, chapter_id, bank_details_encrypted, bank_details_hint, created_at, purge_after)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.name,
        input.email ?? "",
        input.chapterId ?? null,
        encrypted ?? null,
        hint ?? "",
        nowIso(),
        input.purgeAfter ?? null,
      );
    return Number(result.lastInsertRowid);
  }

  if (encrypted !== undefined) {
    db.prepare(
      `UPDATE payees
       SET name = ?, email = ?, chapter_id = ?, bank_details_encrypted = ?, bank_details_hint = ?, purge_after = ?
       WHERE id = ?`,
    ).run(input.name, input.email ?? "", input.chapterId ?? null, encrypted, hint ?? "", input.purgeAfter ?? null, input.id);
  } else {
    db.prepare(`UPDATE payees SET name = ?, email = ?, chapter_id = ?, purge_after = ? WHERE id = ?`).run(
      input.name,
      input.email ?? "",
      input.chapterId ?? null,
      input.purgeAfter ?? null,
      input.id,
    );
  }

  const exists = db.prepare(`SELECT COUNT(*) AS count FROM payees WHERE id = ?`).get(input.id) as { count: number };
  if (exists.count === 0) throw new Error(`No such payee ${input.id}.`);
  return input.id;
}

/**
 * Wipes stored bank details (not the payee record itself) for anyone whose
 * `purge_after` date has passed. Returns the number of payees purged.
 */
export function purgeOldBankDetails(db: Db, before: string): number {
  const result = db
    .prepare(
      `UPDATE payees SET bank_details_encrypted = NULL, bank_details_hint = ''
       WHERE bank_details_encrypted IS NOT NULL AND purge_after IS NOT NULL AND purge_after <= ?`,
    )
    .run(before);
  return Number(result.changes);
}

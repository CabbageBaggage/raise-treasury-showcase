import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { openMemoryDb, type Db } from "../src/db/index.ts";
import {
  encryptBankDetails,
  decryptBankDetails,
  upsertPayee,
  getPayee,
  listPayees,
  getBankDetails,
  payeeHint,
  hasPayeeKey,
  purgeOldBankDetails,
  upsertPaymentProfile,
  paymentProfileForUser,
  createPaymentDestinationVersion,
  getPaymentDestinationVersion,
  getPaymentDestinationBankDetails,
  purgeBankDetails,
  type BankDetails,
} from "../src/domain/payees.ts";

// A syntactically valid 64-hex-char (32 byte) test key. Not a secret — it
// only ever protects data created inside these tests.
const TEST_KEY = "0123456789abcdef".repeat(4);

const SAMPLE: BankDetails = { accountName: "Jane Doe", sortCode: "12-34-56", accountNumber: "00001111" };

function withKey<T>(work: () => T): T {
  const previous = process.env["RAISE_PAYEE_KEY"];
  process.env["RAISE_PAYEE_KEY"] = TEST_KEY;
  try {
    return work();
  } finally {
    if (previous === undefined) delete process.env["RAISE_PAYEE_KEY"];
    else process.env["RAISE_PAYEE_KEY"] = previous;
  }
}

function withoutKey<T>(work: () => T): T {
  const previous = process.env["RAISE_PAYEE_KEY"];
  delete process.env["RAISE_PAYEE_KEY"];
  try {
    return work();
  } finally {
    if (previous !== undefined) process.env["RAISE_PAYEE_KEY"] = previous;
  }
}

describe("encryptBankDetails / decryptBankDetails", () => {
  test("round-trips exactly", () => {
    withKey(() => {
      const blob = encryptBankDetails(SAMPLE);
      const decrypted = decryptBankDetails(blob);
      assert.deepEqual(decrypted, SAMPLE);
    });
  });

  test("the stored blob does not contain the plaintext account number", () => {
    withKey(() => {
      const blob = encryptBankDetails(SAMPLE);
      assert.equal(blob.toString("latin1").includes(SAMPLE.accountNumber), false);
      assert.equal(blob.toString("latin1").includes(SAMPLE.sortCode), false);
    });
  });

  test("a tampered ciphertext throws (GCM auth tag catches it)", () => {
    withKey(() => {
      const blob = encryptBankDetails(SAMPLE);
      const tampered = Buffer.from(blob);
      // Flip a byte well inside the ciphertext (after the 12-byte iv and 16-byte tag).
      tampered[30] = (tampered[30] ?? 0) ^ 0xff;
      assert.throws(() => decryptBankDetails(tampered));
    });
  });

  test("a tampered auth tag throws", () => {
    withKey(() => {
      const blob = encryptBankDetails(SAMPLE);
      const tampered = Buffer.from(blob);
      tampered[15] = (tampered[15] ?? 0) ^ 0xff; // inside the auth tag (bytes 12-27)
      assert.throws(() => decryptBankDetails(tampered));
    });
  });

  test("encryptBankDetails throws when RAISE_PAYEE_KEY is unset", () => {
    withoutKey(() => {
      assert.throws(() => encryptBankDetails(SAMPLE), /RAISE_PAYEE_KEY is not set/);
    });
  });

  test("decryptBankDetails throws when RAISE_PAYEE_KEY is unset", () => {
    const blob = withKey(() => encryptBankDetails(SAMPLE));
    withoutKey(() => {
      assert.throws(() => decryptBankDetails(blob), /RAISE_PAYEE_KEY is not set/);
    });
  });

  test("hasPayeeKey reflects the environment", () => {
    withKey(() => assert.equal(hasPayeeKey(), true));
    withoutKey(() => assert.equal(hasPayeeKey(), false));
  });

  test("a malformed key (wrong length) throws a clear error", () => {
    const previous = process.env["RAISE_PAYEE_KEY"];
    process.env["RAISE_PAYEE_KEY"] = "tooshort";
    try {
      assert.throws(() => encryptBankDetails(SAMPLE), /64 hex characters/);
    } finally {
      if (previous === undefined) delete process.env["RAISE_PAYEE_KEY"];
      else process.env["RAISE_PAYEE_KEY"] = previous;
    }
  });
});

describe("payeeHint", () => {
  test("shows only the last 4 digits", () => {
    assert.equal(payeeHint(SAMPLE), "•••• 1111");
  });

  test("strips non-digit characters (e.g. spaces) before taking the last 4", () => {
    assert.equal(payeeHint({ ...SAMPLE, accountNumber: "0000 1111" }), "•••• 1111");
  });

  test("short account numbers degrade gracefully rather than throwing", () => {
    assert.equal(payeeHint({ ...SAMPLE, accountNumber: "12" }), "•••• 12");
  });
});

describe("upsertPayee / getPayee / listPayees / getBankDetails", () => {
  let db: Db;
  beforeEach(() => {
    db = openMemoryDb();
  });

  test("refuses to store bank details at all when RAISE_PAYEE_KEY is unset", () => {
    withoutKey(() => {
      assert.throws(() => upsertPayee(db, { name: "Jane Doe", bankDetails: SAMPLE }), /RAISE_PAYEE_KEY is not set/);
    });
    // Nothing was written — not the payee, not a plaintext row.
    assert.equal(listPayees(db).length, 0);
  });

  test("a payee can be created without bank details even when no key is set", () => {
    const id = withoutKey(() => upsertPayee(db, { name: "Jane Doe" }));
    const payee = getPayee(db, id);
    assert.equal(payee?.name, "Jane Doe");
    assert.equal(payee?.hasBankDetails, false);
    assert.equal(payee?.bankDetailsHint, "");
  });

  test("creating a payee with bank details stores a hint and round-trips via getBankDetails", () => {
    withKey(() => {
      const id = upsertPayee(db, { name: "Jane Doe", bankDetails: SAMPLE });
      const payee = getPayee(db, id);
      assert.equal(payee?.hasBankDetails, true);
      assert.equal(payee?.bankDetailsHint, "•••• 1111");

      const details = getBankDetails(db, id);
      assert.deepEqual(details, SAMPLE);
    });
  });

  test("no list query returns decrypted (or encrypted) bank details", () => {
    withKey(() => {
      upsertPayee(db, { name: "Jane Doe", bankDetails: SAMPLE });
      upsertPayee(db, { name: "John Roe", bankDetails: { ...SAMPLE, accountNumber: "99999999" } });

      const all = listPayees(db);
      const serialised = JSON.stringify(all);
      assert.equal(serialised.includes(SAMPLE.accountNumber), false);
      assert.equal(serialised.includes(SAMPLE.sortCode), false);
      assert.equal(serialised.includes("99999999"), false);

      for (const payee of all) {
        assert.equal(Object.prototype.hasOwnProperty.call(payee, "bankDetails"), false);
        assert.equal(Object.prototype.hasOwnProperty.call(payee, "bankDetailsEncrypted"), false);
      }
    });
  });

  test("updating a payee without passing bankDetails leaves existing bank details untouched", () => {
    withKey(() => {
      const id = upsertPayee(db, { name: "Jane Doe", bankDetails: SAMPLE });
      upsertPayee(db, { id, name: "Jane D. Doe" });

      const payee = getPayee(db, id);
      assert.equal(payee?.name, "Jane D. Doe");
      assert.equal(payee?.hasBankDetails, true);
      assert.deepEqual(getBankDetails(db, id), SAMPLE);
    });
  });

  test("getBankDetails throws for a payee with no bank details on file", () => {
    const id = withoutKey(() => upsertPayee(db, { name: "No Bank Details" }));
    withKey(() => {
      assert.throws(() => getBankDetails(db, id), /has no bank details/);
    });
  });

  test("listPayees filters by chapter", () => {
    db.prepare(`INSERT INTO chapters (id, name, aliases, status, is_national) VALUES ('durham','Durham','','active',0)`).run();
    db.prepare(`INSERT INTO chapters (id, name, aliases, status, is_national) VALUES ('oxford','Oxford','','active',0)`).run();
    withoutKey(() => {
      upsertPayee(db, { name: "Durham Payee", chapterId: "durham" });
      upsertPayee(db, { name: "Oxford Payee", chapterId: "oxford" });
    });

    const durham = listPayees(db, { chapterId: "durham" });
    assert.equal(durham.length, 1);
    assert.equal(durham[0]?.name, "Durham Payee");
  });
});

describe("purgeOldBankDetails", () => {
  let db: Db;
  beforeEach(() => {
    db = openMemoryDb();
  });

  test("wipes bank details whose purge_after date has passed, leaves the payee record", () => {
    const id = withKey(() => upsertPayee(db, { name: "Jane Doe", bankDetails: SAMPLE, purgeAfter: "2026-01-01" }));

    const purged = purgeOldBankDetails(db, "2026-06-01");
    assert.equal(purged, 1);

    const payee = getPayee(db, id);
    assert.equal(payee?.name, "Jane Doe");
    assert.equal(payee?.hasBankDetails, false);
    assert.equal(payee?.bankDetailsHint, "");
  });

  test("leaves bank details alone when purge_after has not yet passed", () => {
    withKey(() => upsertPayee(db, { name: "Jane Doe", bankDetails: SAMPLE, purgeAfter: "2027-01-01" }));

    const purged = purgeOldBankDetails(db, "2026-06-01");
    assert.equal(purged, 0);
  });

  test("leaves payees with no purge_after set alone", () => {
    withKey(() => upsertPayee(db, { name: "Jane Doe", bankDetails: SAMPLE }));
    const purged = purgeOldBankDetails(db, "2099-01-01");
    assert.equal(purged, 0);
  });
});

describe("private user-owned payment profiles and immutable destinations", () => {
  let db: Db;
  let firstUserId: number;
  let secondUserId: number;

  beforeEach(() => {
    db = openMemoryDb();
    db.prepare(`INSERT INTO chapters (id,name,aliases,status,is_national) VALUES ('durham','Durham','','active',0)`).run();
    const insertUser = db.prepare(
      `INSERT INTO users (email,name,role,active,created_at) VALUES (?,?, 'viewer',1,'2026-08-19T00:00:00.000Z')`,
    );
    firstUserId = Number(insertUser.run("first@example.com", "First member").lastInsertRowid);
    secondUserId = Number(insertUser.run("second@example.com", "Second member").lastInsertRowid);
  });

  test("two members of one chapter keep separate profiles and an edit cannot change a frozen request destination", () => {
    withKey(() => {
      const firstPayee = upsertPaymentProfile(db, {
        ownerUserId: firstUserId,
        chapterId: "durham",
        email: "FIRST@example.com",
        details: SAMPLE,
      });
      const secondPayee = upsertPaymentProfile(db, {
        ownerUserId: secondUserId,
        chapterId: "durham",
        email: "second@example.com",
        details: { ...SAMPLE, accountName: "John Roe", accountNumber: "12345678" },
      });
      assert.notEqual(firstPayee, secondPayee);
      assert.equal(paymentProfileForUser(db, firstUserId)?.email, "first@example.com");
      assert.equal(paymentProfileForUser(db, secondUserId)?.bankDetailsHint, "•••• 5678");

      const versionId = createPaymentDestinationVersion(db, firstUserId);
      upsertPaymentProfile(db, {
        ownerUserId: firstUserId,
        chapterId: "durham",
        email: "first@example.com",
        details: { ...SAMPLE, accountNumber: "87654321" },
      });

      assert.equal(paymentProfileForUser(db, firstUserId)?.bankDetailsHint, "•••• 4321");
      assert.equal(getPaymentDestinationVersion(db, versionId)?.bankDetailsHint, "•••• 1111");
      assert.deepEqual(getPaymentDestinationBankDetails(db, versionId), SAMPLE);
    });
  });

  test("the 90-day purge is dry-run first, skips legal holds, and removes only complete bank details", () => {
    withKey(() => {
      const payeeId = upsertPaymentProfile(db, {
        ownerUserId: firstUserId,
        chapterId: "durham",
        email: "first@example.com",
        details: SAMPLE,
      });
      const versionId = createPaymentDestinationVersion(db, firstUserId);
      db.prepare("UPDATE payees SET access_removed_at='2026-01-01' WHERE id=?").run(payeeId);
      db.prepare(
        `INSERT INTO payment_requests
           (ref,chapter_id,submitted_at,requester_name,amount_pence,purpose,status,
            payment_destination_version_id,payment_destination_required)
         VALUES ('REQ-2026-PURGE','durham','2026-01-01T00:00:00.000Z','First member',1000,'Test','rejected',?,1)`,
      ).run(versionId);

      const dryRun = purgeBankDetails(db, { before: "2026-05-01", actor: "test dry run" });
      assert.deepEqual(dryRun.profileIds, [payeeId]);
      assert.deepEqual(dryRun.destinationVersionIds, [versionId]);
      assert.deepEqual(getPaymentDestinationBankDetails(db, versionId), SAMPLE);

      const applied = purgeBankDetails(db, { before: "2026-05-01", actor: "test apply", apply: true });
      assert.deepEqual(applied, dryRun);
      assert.equal(getPayee(db, payeeId)?.hasBankDetails, false);
      assert.throws(() => getPaymentDestinationBankDetails(db, versionId), /purged/);

      const modes = db.prepare("SELECT mode FROM bank_detail_purge_runs ORDER BY id").all() as Array<{ mode: string }>;
      assert.deepEqual(modes.map((row) => row.mode), ["dry_run", "apply"]);
    });
  });

  test("a legal hold excludes both profile and destination from purge", () => {
    withKey(() => {
      const payeeId = upsertPaymentProfile(db, {
        ownerUserId: firstUserId,
        chapterId: "durham",
        email: "first@example.com",
        details: SAMPLE,
      });
      const versionId = createPaymentDestinationVersion(db, firstUserId);
      db.prepare("UPDATE payees SET access_removed_at='2026-01-01',legal_hold=1,legal_hold_reason='Active enquiry' WHERE id=?").run(payeeId);
      db.prepare("UPDATE payment_destination_versions SET legal_hold=1,legal_hold_reason='Active enquiry' WHERE id=?").run(versionId);
      db.prepare(
        `INSERT INTO payment_requests
           (ref,chapter_id,submitted_at,requester_name,amount_pence,purpose,status,
            payment_destination_version_id,payment_destination_required)
         VALUES ('REQ-2026-HOLD','durham','2026-01-01T00:00:00.000Z','First member',1000,'Test','rejected',?,1)`,
      ).run(versionId);
      assert.deepEqual(purgeBankDetails(db, { before: "2030-01-01", actor: "test" }), {
        profileIds: [],
        destinationVersionIds: [],
      });
    });
  });
});

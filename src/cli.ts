import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { openDb, DEFAULT_DB_PATH } from "./db/index.ts";
import { importCoopCsv } from "./bank/import.ts";
import { formatPence } from "./core/money.ts";
import { getPenceSetting, setSetting } from "./domain/settings.ts";
import { runIntegrityChecks } from "./domain/balances.ts";
import { reconstruct } from "./reconstruction/run.ts";
import { renderReconstructionReport } from "./reconstruction/report.ts";
import { backupBundle, snapshot } from "./ops/snapshot.ts";
import { listEncryptedBackups, restoreTestBackup } from "./ops/offsite-backup.ts";
import { ejectToCsv } from "./reports/eject.ts";
import { requestsBreachingSla } from "./domain/requests.ts";
import { queueSlaDigest } from "./domain/request-notifications.ts";
import { dispatchPending } from "./domain/notifications.ts";
import { configurationReadiness, databaseReadiness } from "./ops/readiness.ts";
import { importStripePaymentsCsv } from "./stripe/import.ts";
import { importPlatformDonationsCsv } from "./platform/import.ts";
import { resolveDriveReviewIfReconciled } from "./domain/drive-review.ts";

const DEFAULT_BANK_CSV = "examples/sample-coop-bank.csv";

const USAGE = `Raise Treasury

  npm run treasury -- reconstruct [bank.csv]   Build the ledger from scratch (Phase 1);
                                               defaults to ${DEFAULT_BANK_CSV}
  npm run treasury -- report [--out FILE]      Print the reconstruction report
  npm run treasury -- import-bank <file.csv>   Import another Co-op export
  npm run treasury -- import-stripe <file.csv> Import donor-free Stripe accounting rows
  npm run treasury -- import-platform <file.csv> Import a pseudonymous platform export
  npm run treasury -- verify                   Run the integrity checks
  npm run treasury -- set <key> <value>        Change a setting
  npm run treasury -- snapshot [dir]           Write a consistent backup copy
  npm run treasury -- backup [dir]             Back up database and uploaded receipts
  npm run treasury -- backups                  List the encrypted off-volume backups
  npm run treasury -- restore-test [key]       Restore the newest off-volume backup and check it
  npm run treasury -- eject [dir]              Dump every table to CSV (the escape hatch)
  npm run treasury -- nag                      Queue the approved-but-unpaid digest (run daily)
  npm run treasury -- send                     Send everything waiting in the outbox
  npm run treasury -- readiness                Check data and production configuration

  --db PATH   use a database other than ${DEFAULT_DB_PATH}
`;

async function main(argv: readonly string[]): Promise<number> {
  const args = [...argv];
  let dbPath = DEFAULT_DB_PATH;

  const dbFlag = args.indexOf("--db");
  if (dbFlag !== -1) {
    dbPath = args[dbFlag + 1] ?? DEFAULT_DB_PATH;
    args.splice(dbFlag, 2);
  }

  const command = args[0];

  switch (command) {
    case "reconstruct": {
      const csv = args[1] ?? DEFAULT_BANK_CSV;
      if (!existsSync(csv)) {
        console.error(`Bank export not found: ${csv}`);
        return 1;
      }
      const db = openDb(dbPath);
      const result = reconstruct(db, csv);
      if (csv.replaceAll("\\", "/").includes("examples/")) console.log("SAMPLE DATA: synthetic demo books, not RAISE's accounts.");
      console.log(`Imported ${result.bankRows} bank rows (${result.bankRowsInserted} new).`);
      console.log(`Posted ${result.ledgerEntries} ledger entries.`);
      console.log(
        `Opening ${formatPence(result.openingTotalPence)} ` +
          `${result.bankNetPence < 0 ? "-" : "+"} ${formatPence(Math.abs(result.bankNetPence))} ` +
          `= ${formatPence(result.closingTotalPence)}`,
      );

      const checks = runIntegrityChecks(db, getPenceSetting(db, "opening.balance_pence"));
      const failed = checks.filter((check) => !check.passed);
      for (const check of failed) console.error(`FAIL  ${check.name}: ${check.detail}`);
      console.log(failed.length === 0 ? "All integrity checks passed." : `${failed.length} check(s) FAILED.`);
      return failed.length === 0 ? 0 : 1;
    }

    case "report": {
      const db = openDb(dbPath);
      const report = renderReconstructionReport(db);
      const outFlag = args.indexOf("--out");
      if (outFlag !== -1) {
        const path = args[outFlag + 1];
        if (path === undefined) {
          console.error("--out needs a file path");
          return 1;
        }
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, `${report}\n`, "utf8");
        console.log(`Written to ${path}`);
      } else {
        console.log(report);
      }
      return 0;
    }

    case "import-bank": {
      const csv = args[1];
      if (csv === undefined) {
        console.error("import-bank needs a CSV path");
        return 1;
      }
      const db = openDb(dbPath);
      const result = importCoopCsv(db, readFileSync(csv, "utf8"), csv);
      console.log(
        `${result.parsed.transactions.length} rows: ${result.inserted} new, ${result.alreadyPresent} already present.`,
      );
      if (result.fileAlreadyImported) console.log("This exact file had already been imported.");
      console.log(`Net movement in this file: ${formatPence(result.parsed.netPence)}`);
      if (result.inserted > 0) {
        console.log("New rows are NOT yet posted to the ledger — they need classifying.");
      }
      return 0;
    }

    case "import-stripe": {
      const csv = args[1];
      if (csv === undefined) {
        console.error("import-stripe needs a CSV path");
        return 1;
      }
      const db = openDb(dbPath);
      const result = importStripePaymentsCsv(db, readFileSync(csv, "utf8"), csv);
      console.log(
        `${result.parsed.payments.length} parsed rows; retained ${result.parsed.totals.count} Paid donor-free rows: ` +
          `${result.inserted} new, ${result.alreadyPresent} already present.`,
      );
      if (result.fileAlreadyImported) console.log("This exact file had already been imported.");
      console.log(`Paid net: ${formatPence(result.parsed.totals.netPence)}`);
      return 0;
    }

    case "import-platform": {
      const csv = args[1];
      if (csv === undefined) {
        console.error("import-platform needs a CSV path");
        return 1;
      }
      const db = openDb(dbPath);
      const result = importPlatformDonationsCsv(db, readFileSync(csv, "utf8"), csv);
      console.log(
        `${result.parsed.sourceRowCount} parsed rows; retained ${result.parsed.donations.length} counted donor-free rows: ` +
          `${result.inserted} new, ${result.alreadyPresent} already present, ${result.parsed.discardedRowCount} excluded.`,
      );
      if (result.fileAlreadyImported) console.log("This exact file had already been imported.");
      const review = resolveDriveReviewIfReconciled(db, "Treasurer platform CSV import");
      console.log(review.resolved ? "The 2026 drive attribution review is reconciled and closed." : `Drive review remains open: ${review.message}`);
      return 0;
    }

    case "verify": {
      const db = openDb(dbPath);
      const checks = runIntegrityChecks(db, getPenceSetting(db, "opening.balance_pence"));
      for (const check of checks) console.log(`${check.passed ? "PASS" : "FAIL"}  ${check.name}: ${check.detail}`);
      return checks.every((check) => check.passed) ? 0 : 1;
    }

    case "readiness": {
      const db = openDb(dbPath);
      const checks = [...databaseReadiness(db), ...configurationReadiness()];
      for (const check of checks) {
        console.log(`${check.passed ? "PASS" : check.required ? "FAIL" : "WARN"}  ${check.name}: ${check.detail}`);
      }
      return checks.every((check) => check.passed || !check.required) ? 0 : 1;
    }

    case "snapshot": {
      const db = openDb(dbPath);
      const result = snapshot(db, args[1] ?? "snapshots");
      console.log(`${result.path} (${Math.round(result.bytes / 1024)} KB)`);
      if (result.pruned.length > 0) console.log(`Pruned ${result.pruned.length} old snapshot(s).`);
      return 0;
    }

    case "backup": {
      const db = openDb(dbPath);
      const result = backupBundle(
        db,
        args[1] ?? "backups",
        process.env["RAISE_RECEIPT_DIR"] ?? "receipts/",
      );
      console.log(`Restorable backup written to ${result.path}.`);
      console.log(result.receiptsIncluded ? "Database and receipts included." : "Database included; no receipt directory exists yet.");
      if (result.pruned.length > 0) console.log(`Pruned ${result.pruned.length} old backup(s).`);
      return 0;
    }

    case "backups": {
      const backups = await listEncryptedBackups();
      if (backups.length === 0) {
        console.log("No encrypted backups are in the bucket yet.");
        return 1;
      }
      for (const backup of backups) {
        console.log(`${backup.objectKey}  ${Math.round(backup.bytes / 1024)} KB  ${backup.lastModified ?? "unknown date"}`);
      }
      return 0;
    }

    // A restore test never opens the live database, so it deliberately does not
    // honour --db: the point is to read what is actually in the bucket.
    case "restore-test": {
      const result = await restoreTestBackup({
        workDir: args[2] ?? "out/restore-test",
        ...(args[1] === undefined ? {} : { objectKey: args[1] }),
      });
      const age = result.ageHours === undefined ? "age unknown" : `${Math.round(result.ageHours)} hours old`;
      console.log(`Restored ${result.objectKey} (${Math.round(result.encryptedBytes / 1024)} KB, uploaded ${result.lastModified ?? "at an unknown time"}, ${age}).`);
      console.log(`Schema ${result.schemaVersion} (${result.schemaState}); PRAGMA quick_check ${result.quickCheck}; ${result.foreignKeyFailures} foreign-key failure(s); ${result.receiptFiles} receipt file(s).`);
      for (const check of result.checks) {
        console.log(`${check.passed ? "PASS" : "FAIL"}  ${check.name}: ${check.detail}`);
      }
      for (const warning of result.warnings) {
        console.log(`WARN  ${warning}`);
      }
      console.log(
        result.passed
          ? "Restore test passed. This backup would recover the books."
          : "Restore test FAILED. Do not rely on this backup; investigate before it is needed.",
      );
      return result.passed ? 0 : 1;
    }

    case "eject": {
      const db = openDb(dbPath);
      const outDir = args[1] ?? "out/eject";
      const result = ejectToCsv(db, outDir);
      console.log(`Wrote ${result.files.length} CSV file(s) to ${outDir}`);
      console.log("These load straight into Google Sheets. Payee bank details are deliberately excluded.");
      return 0;
    }

    case "nag": {
      const db = openDb(dbPath);
      const breaches = requestsBreachingSla(db);
      const queued = queueSlaDigest(db, breaches);
      console.log(
        breaches.length === 0
          ? "No approved-but-unpaid requests past the SLA."
          : `${breaches.length} request(s) past the SLA; queued ${queued} digest(s).`,
      );
      for (const breach of breaches) {
        console.log(`  ${breach.ref}  ${formatPence(breach.amountPence)}  approved ${breach.daysApproved} days ago`);
      }
      return 0;
    }

    case "send": {
      const db = openDb(dbPath);
      const result = await dispatchPending(db);
      console.log(`sent ${result.sent}, failed ${result.failed}, skipped ${result.skipped}`);
      if (result.skipped > 0) {
        console.log("Skipped means Resend delivery is disabled or not configured — see the Resend settings in README.md.");
      }
      return result.failed > 0 ? 1 : 0;
    }

    case "set": {
      const key = args[1];
      const value = args[2];
      if (key === undefined || value === undefined) {
        console.error("set needs a key and a value");
        return 1;
      }
      const db = openDb(dbPath);
      setSetting(db, key, value);
      console.log(`${key} = ${value}`);
      return 0;
    }

    default:
      console.log(USAGE);
      return command === undefined || command === "help" ? 0 : 1;
  }
}

process.exitCode = await main(process.argv.slice(2));

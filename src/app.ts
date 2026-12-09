import { openDb, DEFAULT_DB_PATH } from "./db/index.ts";
import { startServer } from "./web/server.ts";
import { ROUTES } from "./web/routes.ts";
import { assertBooksInitialised, assertRuntimeReady } from "./ops/readiness.ts";
import { startOperationsScheduler } from "./ops/scheduler.ts";
import { seedDatabaseIfMissing } from "./ops/bootstrap.ts";
import { bootstrapHistoricalBudget, closeEndedBudgets } from "./domain/budget.ts";
import { backupBeforeMigration } from "./ops/pre-migration-backup.ts";

const port = Number(process.env["PORT"] ?? 8080);
const dbPath = process.env["RAISE_DB"] ?? DEFAULT_DB_PATH;

if (seedDatabaseIfMissing(dbPath)) console.log(`[bootstrap] Seeded new persistent volume at ${dbPath}.`);
const preMigrationBackup = backupBeforeMigration(dbPath);
if (preMigrationBackup !== undefined) console.log(`[migration] Verified pre-migration backup at ${preMigrationBackup}.`);
const db = openDb(dbPath);
assertBooksInitialised(db);
bootstrapHistoricalBudget(db);
closeEndedBudgets(db);
assertRuntimeReady(db);
startServer(db, ROUTES, port);
startOperationsScheduler(db);

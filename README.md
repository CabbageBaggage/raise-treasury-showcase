# Raise Treasury

The finance system for **RAISE: A Celebration of Giving**, a UK student charity that runs
fundraising drives through university chapters. One ledger, one database file, and a bank import
that refuses to leave a bank line unposted.

## About this repository

I built this to replace RAISE's old ledger. Chapters spend money and claim it back, donations
arrive through a fundraising platform and Stripe, and the student donations are passed on to the
Against Malaria Foundation, so the charity holds a mix of its own money, chapter money and money
it owes someone else. The app rebuilds the books from the bank export, so every penny in the
ledger ties back to a bank line and each chapter's balance can be trusted.

This is a public copy of a private repository. It contains only synthetic data: every figure in
the code and tests is made up, and the history starts afresh. The private original is not
included. It is the same codebase, with synthetic data in place of the charity's records.

Things I think are worth a look:

- `src/reconstruction/` rebuilds a full year of books from a bank CSV and refuses to finish if
  any bank line is left unposted or the balances don't tie.
- `src/web/` is the app chapter leaders and the treasurer use: expense requests, approvals,
  receipts, budgets and reports, with Google sign-in and role-based access.
- `src/receipts/` reads uploaded receipts with an LLM but never lets it approve anything, so a
  wrong extraction falls back to a person checking it.
- `tests/` has around 500 tests, and CI builds and boots the production Docker image on every pull request and push to `main`.

To try it locally with the sample data:

```bash
npm install
npm test
node src/cli.ts reconstruct examples/sample-coop-bank.csv --db demo.db
node src/cli.ts report --db demo.db
```

---

## Running it

You need **Node 24 or later**. The database is Node's built-in SQLite and Node executes the
TypeScript directly. Production dependencies provide receipt extraction,
encrypted object-storage backups and archive creation.

```bash
npm install          # dev-only: TypeScript and its Node types
npm test             # the full suite
npm run typecheck
```

Rebuild the ledger from a bank export and print the reconstruction:

```bash
node src/cli.ts reconstruct examples/sample-coop-bank.csv
node src/cli.ts report --out out/reconstruction.txt
```

Start the web app:

```bash
RAISE_TREASURER_PASSWORD=... RAISE_SECRET=... node src/app.ts
```

### Command line

| Command | What it does |
|---|---|
| `reconstruct [bank.csv]` | Build the ledger from scratch and check it |
| `report [--out FILE]` | The reconstruction report |
| `import-bank <file.csv>` | Import another Co-op export |
| `import-stripe <file.csv>` | Import only donor-free accounting fields from a Stripe Payments export |
| `import-platform <file.csv>` | Import counted accounting fields from a platform pseudonymous export and rerun drive reconciliation |
| `verify` | Run the integrity checks and exit non-zero if any fail |
| `set <key> <value>` | Change a setting |
| `snapshot [dir]` | A consistent backup copy, safe to run against the live database |
| `backup [dir]` | A restorable database-and-receipts backup bundle |
| `eject [dir]` | Dump every table to CSV, the escape hatch |
| `readiness` | Check the books and production configuration |

Add `--db PATH` to any of them to work on a different database file.

### Environment

| Variable | Needed for |
|---|---|
| `RAISE_SECRET` | Signing session cookies. Without it, sign-ins do not survive a restart |
| `RAISE_PAYEE_KEY` | 64 hex characters. Encrypts payee bank details. **Without it the app refuses to store bank details at all**, by design |
| `RAISE_PUBLIC_URL` | Canonical production HTTPS origin; used for OAuth and POST-origin checks |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google sign-in. Redirect URI is `<your address>/auth/google/callback` |
| `GOOGLE_BOOTSTRAP_EMAIL` | Your own Google address. The first sign-in against an empty allowlist creates it as treasurer, otherwise nobody could ever get in |
| `RAISE_TREASURER_PASSWORD` | Required incident-recovery password. Recovery sessions cannot approve requests or reveal bank details |
| `RAISE_DIRECTOR_PASSWORD` | Optional legacy Director recovery path; it must be different from the Treasurer password and has the same safety limits |
| `RAISE_RESEND_API_KEY`, `RAISE_RESEND_WEBHOOK_SECRET` | Domain-restricted HTTPS sending and signed provider events for the Treasury-only Resend setup |
| `RAISE_EMAIL_DELIVERY_ENABLED` | Literal `true` enables delivery. Leave false or unset while messages should remain queued |
| `OPENAI_API_KEY` | Strict, evidence-bearing receipt extraction with GPT-5.6 Luna at maximum reasoning effort. Extraction never approves a request and fails closed to manual review |
| `RAISE_BACKUP_KEY` | 64 hex characters. Encrypts complete off-volume backup bundles with AES-256-GCM |
| `AWS_ENDPOINT_URL`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_S3_BUCKET_NAME`, `AWS_DEFAULT_REGION` | S3-compatible off-volume backup storage (the deployment configuration uses Railway Object Storage) |
| `PORT`, `RAISE_DB`, `RAISE_RECEIPT_DIR` | Optional; default 8080, `treasury.db`, `receipts/` |

Local development remains forgiving. In production the app refuses to start without the stable
session secret, payee key, canonical HTTPS URL, Treasurer recovery password, Google sign-in, Resend
configuration, receipt extraction, encrypted off-volume backup configuration and an
initialised, internally consistent database.

### Scheduled operations

The single application process runs non-overlapping operations automatically:

- queued Resend HTTPS delivery each minute when explicitly enabled;
- one SLA digest per calendar day;
- one encrypted database-and-receipts backup per day, retained off-volume.

The `nag`, `send`, and `backup` commands remain available for recovery and
one-off administration, but production does not need a second cron service.

## How it is put together

```
src/core/      money (integer pence), dates, CSV reading
src/db/        schema.sql and the connection
src/domain/    chapters, funds, balances, settings: the model
src/bank/      Co-op CSV parser and importer
src/stripe/    Stripe Payments CSV importer
src/platform/  PII-minimised platform CSV parser, importer and attribution
src/reconstruction/  Phase 1: opening position, posting rules, transfers, open items
src/reports/   drive reconciliation, statutory accounts, examiner pack, eject-to-CSV
src/web/       the server, and one module per page
```

Four rules run through all of it:

1. **Money is an integer number of pence.** Pounds exist only when parsing an import or rendering
   a report. No float ever touches an amount.
2. **CSVs are parsed by header name, never by column position.** Export columns can be
   reordered between versions, and the Co-op pads its rows with blank columns.
3. **Every bank row must end up posted**, and each row's postings must add back up to the amount
   that moved. This is what stops the ledger drifting from reality.
4. **AMF pass-through is a liability, never a balance.** Money held for someone else is never
   presented as money RAISE can spend.

The integrity identity, checked on every import:

```
unrestricted + chapter-restricted + liabilities = bank balance
```

## Treasurer review workflows

- **Platform attribution:** upload one or more fundraiser exports under Reports, or run
  `import-platform` for each file. The importer validates every row by header name, stores only
  counted accounting fields, and rejects unknown fundraisers or changed accounting data for an
  existing donation id. It reruns the four drive controls and clears the blocked ledger flag only
  when the platform, Stripe, bank and ledger figures reconcile.
- **Closed budget years:** a finished year's budget is read-only history. Each external
  operating cost is linked to its year, chapter and category, zero-plan lines disclose costs that
  were never in the original proposal, and internal transfers, reclassifications and charity
  pass-through payments stay outside operating budget pots.
- **Ledger review:** `/ledger?needs_review=1` separates decisions, missing evidence and blocked
  source data. A resolution requires an evidence note and records the before/after classification
  in the audit trail. External entries can be reclassified; balanced internal entries can only be
  confirmed here.

## Data in this repository

None of the charity's real data is here. `examples/sample-coop-bank.csv` is a made-up bank export,
and every figure in the reconstruction, migrations and tests is invented. The review decisions, open
items and settings notes that ship with the sample books are illustrative scenarios, not records of
real decisions.

The importers are built so real exports stay minimal too. The bank importer discards the
`Additional Info` column (which holds counterparty sort codes and account numbers), the Stripe
importer discards customer emails, descriptions and card ids, and the platform importer ignores
donor names, emails, addresses and payment identifiers without storing the raw upload.

Payee bank details entered through the app are separate: AES-256-GCM encrypted, readable only by
the treasurer, never included in any export, and purged annually.

## Deploying

There is a hardened `Dockerfile` and no build step, and it is configured for Railway. The non-negotiable
requirements are:

- **one app instance** with a persistent volume mounted at `/data`;
- environment variables held in the host's secret manager;
- scheduled delivery, SLA reminders, and off-site database-plus-receipts backups.

Production backups use SQLite's consistent backup API, include every uploaded
receipt, encrypt the archive with AES-256-GCM, upload it to S3-compatible
object storage (Railway Object Storage in this configuration), retain 30
remote restore points and keep seven local bundles. A wrong key or a modified
archive fails authentication instead of restoring corrupted books.

## Getting out

If this application is ever abandoned, the books must survive it. These commands guarantee that:

- **`eject`** dumps every table to CSVs that load straight into Google Sheets;
- **`snapshot`** writes a consistent copy of the live database (SQLite's backup API, safe while the app
  is running), and **`backup`** writes a restorable bundle of the database plus every uploaded receipt.

Neither depends on this code still running, or on anyone understanding TypeScript.

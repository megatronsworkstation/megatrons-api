# Completed API verification — 16 October 2026

All 18 former scaffold operations and private receipt persistence are implemented locally on
`passing-tests`, based on main `72437d940388d3382dac768507bfa629d3efd64f`. Main's multi-item payment orders,
purchase-based activation, Google userinfo login, and frontend token handoff are retained.
No voucher table or voucher redemption flow was reintroduced.

## Verified results

| Check                                                    | Result                                                 | Evidence                                                         |
| -------------------------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------- |
| TypeScript, ESLint, generated OpenAPI drift              | Pass                                                   | [check-output.txt](check-output.txt)                             |
| Full regression suite                                    | 103 tests across 12 files passed                       | [check-output.txt](check-output.txt)                             |
| WAT helper tests in New York and Tokyo process timezones | 8 tests passed in each timezone                        | [timezone-output.txt](timezone-output.txt)                       |
| Build and separate-process HTTP flow                     | 59 checks passed                                       | [e2e-output.txt](e2e-output.txt), [main-e2e.json](main-e2e.json) |
| Former scaffold coverage                                 | 18 of 18 exercised successfully over HTTP              | [main-e2e.json](main-e2e.json)                                   |
| Unimplemented operation definitions                      | 0 among 50 documented operation definitions            | Generated OpenAPI and E2E assertion                              |
| Database schema generation                               | No schema changes remaining after migration generation | Migration `0006_complete-main-workflows.sql` and snapshot        |

These are local results using Node `v26.8.2` and PostgreSQL 18.6. CI remains configured
for Node 22 and PostgreSQL 17; a remote CI run and those runtime versions were not exercised.
Changes are uncommitted and have not been pushed, merged or deployed. The local application
`.env` and `.env.local`, existing stash and unrelated `.claude/` directory were preserved.
The [earlier report](../main.md) describes the prior incomplete snapshot.

## Completed behavior

- Customer creation always creates a USER, supports queued Google sign-in invitations,
  detects duplicate addresses, and exposes detail and filtered cursor lists.
- Admin profile edits support a pending email change. The new address is not committed until
  a single-use, expiring verification token is proved through the confirmation endpoint.
  Confirmation revokes old sessions and linked provider identities. Tokens are hashed in
  the pending table and encrypted in the email outbox. Admin identities remain restricted
  to provisioning outside customer administration.
- Suspension and deactivation revoke all logins and pending email changes, without deleting
  purchase or attendance history. Reactivation does not revive old session cookies.
- Purchase detail includes the order's shared receipt history; receipt access enforces owner
  or admin authorization, including receipts shared across multi-item checkout.
- Receipt JPEG/PNG/PDF bytes are validated and PUT into private S3-compatible storage before
  a receipt/order commits. GET URLs are signed, short-lived attachments. The SDK uses explicit
  configured credentials. A durable journal records remote write intent; cleanup locks it
  and deletes only expired objects without a committed receipt reference. Failed storage
  writes and failed database writes permit retry with the same idempotency key.
- Check-in previews show eligibility and proposed access. Combined confirmation verifies
  the entire order amount, latest receipt, destination and bank-reference reuse, then
  activates the selected purchase and records attendance in the same transaction. A failed
  activation rolls payment verification back.
- Existing-session attendance deduplicates each WAT date and consumes attendance days only
  once. All check-in paths share customer locking, account checks, opening hours, late-hour
  acknowledgement and exclusive deadlines. Session details, effective-status history,
  active lists and attendance lists return the declared response shapes.
- Payment review records real customer, receipt, bank-reference, destination and amount data.
  Cross-order reuse of a provided bank reference is rejected; multi-item allocations remain
  separate purchase amounts. Main's quick verify action remains available without a bank
  reference, with an explicit `MANUAL-...` audit reference instead of pretending it is a bank id.
- Cron expires sessions, removes expired metadata, cleans orphaned uploads, and drains the
  notification outbox. Recoverable leases and stable provider idempotency keys prevent
  overlapping workers from delivering the same event twice. Missing credentials defer jobs.
  Non-test writes register a bounded background drain with the Vercel function lifetime;
  cron recovers pending work. Retried mail is bounded by attempts and a seven-day window.

## End-to-end proof

The runner creates a fresh database, migrates it, starts a separate process serving the
compiled API, and starts isolated local S3 and mail acceptance fixtures. It exercises all
former 18 operations, including both customer/admin receipt downloads, and compares the
returned bytes with the original PNG. It also exercises combined verification/check-in,
existing attendance, suspension/reactivation/deactivation, email confirmation from the
rendered mail link, a transient mail failure and retry, SSE connection, and logout.

The API setup uses seeded customer/admin cookies. Google-provider responses are separately
mocked in the regression tests; no real consent flow or mailbox is involved. The E2E runner
first verifies a closed-day failure, then changes only its child process's schedule override
for successful access. It does not edit business configuration.

The final E2E fixture had 5 purchase items,
2 attendance records and 14 business events.
The local mail fixture accepted 5 distinct notification requests.
No mail left the local process. Fixture processes, storage files and the E2E database were
removed afterward.

Additional tests force attendance and receipt database failures to verify rollback; force
storage failures to verify retry; verify orphan cleanup preserves referenced objects;
check receipt ownership; exercise overlapping notification workers; reject stale receipts,
wrong amounts and reused bank references; and verify returning attendance-day accounting.

| Former scaffold operation | Verification     |
| ------------------------- | ---------------- |
| `runCron`                 | Passed over HTTP |
| `getMyPurchaseSession`    | Passed over HTTP |
| `getMyReceiptUrl`         | Passed over HTTP |
| `addUser`                 | Passed over HTTP |
| `getUser`                 | Passed over HTTP |
| `updateUser`              | Passed over HTTP |
| `suspendUser`             | Passed over HTTP |
| `reactivateUser`          | Passed over HTTP |
| `deleteUser`              | Passed over HTTP |
| `adminGetPlan`            | Passed over HTTP |
| `getPurchaseSession`      | Passed over HTTP |
| `getReceiptUrl`           | Passed over HTTP |
| `getCheckInDetails`       | Passed over HTTP |
| `confirmAndCheckIn`       | Passed over HTTP |
| `checkInExistingSession`  | Passed over HTTP |
| `listPastSessions`        | Passed over HTTP |
| `getSession`              | Passed over HTTP |
| `listTodayCheckIns`       | Passed over HTTP |

## Setup and integration requirements

1. Apply migration `0006_complete-main-workflows.sql` to the intended database using
   `npm run db:migrate`. Only disposable local databases were migrated during this task.
2. Provision a private S3-compatible bucket and fill the `S3_*` settings in `.env.example`.
   Block public access; scope the service identity to PutObject/GetObject/DeleteObject on
   `receipts/*`. Use HTTPS in deployed environments. Uploads are capped at 4 MiB per file.
   Receipt metadata created by the earlier code without persisted objects does not recover
   missing file bytes; those files require reupload.
3. Configure Plunk and a verified sender to enable actual outbound mail. The existing daily
   cron schedule is retained. If faster retry recovery is needed, configure a more frequent
   authorized scheduler supported by the host. Background dispatch is already registered
   for successful non-test writes.
4. The frontend needs an `/auth/email-change?token=...` page that posts the token to
   `POST /v1/auth/email-change/confirm`, then prompts Google sign-in with the new email.
   No frontend repository was modified in this task.

## Limits of this verification

S3rver proves local HTTP transport, stored bytes and SDK integration; it does not certify
AWS/provider credentials, public-access policy enforcement, SigV4 validation, or deployed
compatibility. The local mail server proves requests and acceptance handling, not inbox
arrival. Live Google login, frontend browser/cookie behavior, production S3, real Plunk
mailbox delivery and Vercel deployment were not exercised. Apple sign-in remains unsupported
and is outside the 18 scaffold operations implemented here.

Storage uses the official AWS SDK v3
[presigning interface](https://github.com/aws/aws-sdk-js-v3/tree/main/packages/s3-request-presigner).
No cloud infrastructure was provisioned or modified.

## Repeat the verification

```bash
export TEST_DATABASE_URL=postgres://megatron:megatron@localhost:5432/megatron_test
npm run check
npm run test:tz
npm run test:e2e
```

The named test database must be disposable; the regression setup resets it. The E2E command
requires local PostgreSQL and `CREATEDB`, creates a separate database for itself, and cleans it
up in `finally`. `E2E_REPORT=/absolute/path/report.json` chooses its JSON output location.
The [manifest](manifest.json) hashes the final source and evidence used for these results.

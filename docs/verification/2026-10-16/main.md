# Main verification — 16 October 2026

The implemented customer/admin workflows pass locally on `passing-tests`, based on the
latest fetched `origin/main` (`72437d940388d3382dac768507bfa629d3efd64f`). Main is **not a complete working product**:
receipt object persistence is absent and 18 documented operations remain unimplemented.

The previous branch was `codex/v1-implementation` at `54e57f0`. Main was fast-forwarded
before creating `passing-tests`. Existing `.env`, `.env.local`, the backup stash, and
untracked `.claude/` files were preserved. Changes are local and uncommitted; no push,
merge, deployment, or remote CI run was performed.

## Results

| Check                                                       | Result                    | Evidence                                                         |
| ----------------------------------------------------------- | ------------------------- | ---------------------------------------------------------------- |
| TypeScript, ESLint, generated OpenAPI drift                 | Pass                      | [check-output.txt](check-output.txt)                             |
| Full regression suite                                       | 87 passed across 10 files | [check-output.txt](check-output.txt)                             |
| WAT helper tests under New York and Tokyo process timezones | 8 passed in each timezone | [timezone-output.txt](timezone-output.txt)                       |
| Build and separate-process HTTP verification                | 34 checks passed          | [e2e-output.txt](e2e-output.txt), [main-e2e.json](main-e2e.json) |

Local runtime: Node `v26.8.2`, PostgreSQL `18.6 (Homebrew)`. CI is configured for Node 22
and PostgreSQL 17; these results do not establish a remote CI pass or a run on those versions.
The E2E runner is now included in CI so the supported flow is checked in a fresh environment.

The original main runtime suite passed 39 tests, but typechecking failed on removed voucher
fields, lint failed, and the OpenAPI file was stale. The expanded suite adds 48 tests and
exposed actual failures before the fixes were applied.

## How coverage was adapted from the other branch

| Area                          | Main's contract and coverage                                                                                                                                                                                                                                                                                                |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shared infrastructure         | Retained database constraints, idempotency helper, crypto, HTTP/auth/origin plumbing, WAT helpers and SSE tests. Removed voucher fields from fixtures to match migration 0005.                                                                                                                                              |
| Google authentication         | Kept main's access-token/userinfo flow and frontend `/auth/callback?token=...&returnPath=...` transfer. Added mocked-provider tests for PKCE, allowed origins, browser-bound state, replay/concurrency, verified email, inactive accounts and authenticated linking. Did not import the other branch's OIDC implementation. |
| Purchases                     | Tested server-owned prices and frozen snapshots, profile completion, multi-item quantities, shared receipt metadata, whole-order pagination and independent customer orders. Used main's purchase IDs rather than voucher codes.                                                                                            |
| Receipt submission and review | Tested file signatures, 4 MiB request file limit, receipt versions, ownership, stale review rejection, verify/reject order transitions, retries and changed-input conflicts. These checks establish metadata behavior, not file persistence.                                                                                |
| Sessions                      | Tested purchase-based activation, one active session, concurrent duplicates, atomic attendance writes, inactive customers, opening hours, shortened-hour acknowledgement, WAT dates, exclusive expiry, attendance days and termination.                                                                                     |
| Catalog                       | Tested perks, partial updates, merged duration rules, title conflicts, archive/restore, filtering and cursor pages.                                                                                                                                                                                                         |
| V1-only capabilities          | Did not copy voucher redemption, invitations, session-bound CSRF-token contracts, storage adapter or notification worker tests into main. Those implementations and contracts are absent or different here.                                                                                                                 |

## Fixes made

- One test environment selects the same disposable database for schema reset and application
  queries. It ignores the application database and rejects reset targets without a `test`
  name segment. Provider credentials are cleared for tests.
- Purchase starts, checkout, receipt metadata writes, payment review and termination now use
  the existing transactional idempotency helper instead of only checking for a header.
- Checkout validates item quantities and file types/size. Customer identity is part of order
  grouping, locking and review updates, preventing one customer's reference from changing
  another customer's order. Pagination operates on complete orders before loading items.
- Receipt replacement and review serialize on the order, save the actual reviewed receipt,
  and return the requested purchase with real customer and receipt metadata.
- Check-in serializes on the customer and commits session/attendance/event changes together.
  A forced database trigger failure verifies rollback. WAT dates, opening hours, final-day
  deadlines, inactive accounts and shortened-hour acknowledgement are enforced.
- Catalog partial updates preserve omitted type, validate merged plan rules, map database
  title conflicts to `409`, and return valid archive/restore responses.
- OAuth state is browser-bound and consumed with a single atomic update. Invalid provider
  responses, unverified email, inactive accounts and mismatched link identity do not create
  sessions. The frontend token handoff remains in place.
- Regenerated `openapi.json` from route definitions and added `npm run test:e2e` to CI.

Google flow reference: [web-server OAuth state guidance](https://developers.google.com/identity/protocols/oauth2/web-server)
and [userinfo verified_email field](https://developers.google.com/resources/api-libraries/documentation/oauth2/v2/python/latest/oauth2_v2.userinfo.html).
The Google tests stub both HTTP provider responses; they do not establish live Google integration.

## HTTP verification boundary

The runner creates a new local database, applies main's migrations, seeds one customer and
one administrator plus opaque sessions, and serves the compiled app in a separate process.
It exercises health, profile, role guards, catalog creation, purchase start/replay, receipt
metadata submission, multi-item checkout/replay, stale review, verify/replay, purchase lists,
pending check-ins, a closed-day rejection, successful check-in, duplicate check-in, active
views, another-active-plan rejection, termination, rejection, SSE connection and logout.

Successful activation uses an isolated process-only open-day override after verifying the
closed-day error. The runner does not edit the checked-in business schedule. It cleans up its
child process and database in `finally`. Final fixture counts: 3 purchases,
1 attendance record and 7 business events.

Two of the 34 HTTP checks intentionally assert `501` for purchase detail and receipt download.
Those are documented blockers, not successful feature verification. The 18-operation inventory
below comes from generated OpenAPI; it is not a claim that every unfinished route was exercised.

## Remaining blockers

1. **Receipt bytes are discarded after metadata/checksum calculation.** Main has no storage
   adapter or working receipt download path. The placeholder receipt image in the admin
   list was removed; `receiptImageUrl` is now null. Staff cannot inspect an actual stored
   receipt through the API. File persistence and download must be implemented before a
   complete payment-review E2E claim can be made.
2. **18 documented operations remain scaffolds.** Their declared `501` behavior remains,
   including account administration, purchase details/downloads, older check-in routes,
   session detail/history, attendance lists and scheduled maintenance.
3. **Provider and deployment verification is outstanding.** No live Google consent/token
   exchange, browser cookie round-trip, mailbox delivery, deployed Vercel entrypoint or
   production storage was tested. Apple sign-in is also unimplemented.
4. This is targeted regression coverage of implemented paths, not an exhaustive audit of
   every advertised list filter, business requirement or frontend integration.

| Method | Path                                                | Operation                |
| ------ | --------------------------------------------------- | ------------------------ |
| GET    | `/v1/internal/cron/run`                             | `runCron`                |
| GET    | `/v1/me/purchases/{id}`                             | `getMyPurchaseSession`   |
| GET    | `/v1/me/purchases/{id}/receipts/{receiptId}/url`    | `getMyReceiptUrl`        |
| POST   | `/v1/admin/users`                                   | `addUser`                |
| GET    | `/v1/admin/users/{id}`                              | `getUser`                |
| PATCH  | `/v1/admin/users/{id}`                              | `updateUser`             |
| POST   | `/v1/admin/users/{id}/suspend`                      | `suspendUser`            |
| POST   | `/v1/admin/users/{id}/reactivate`                   | `reactivateUser`         |
| POST   | `/v1/admin/users/{id}/deactivate`                   | `deleteUser`             |
| GET    | `/v1/admin/plans/{id}`                              | `adminGetPlan`           |
| GET    | `/v1/admin/purchases/{id}`                          | `getPurchaseSession`     |
| GET    | `/v1/admin/purchases/{id}/receipts/{receiptId}/url` | `getReceiptUrl`          |
| GET    | `/v1/admin/check-in/{purchaseId}`                   | `getCheckInDetails`      |
| POST   | `/v1/admin/check-in/confirm`                        | `confirmAndCheckIn`      |
| POST   | `/v1/admin/sessions/{id}/check-in`                  | `checkInExistingSession` |
| GET    | `/v1/admin/sessions`                                | `listPastSessions`       |
| GET    | `/v1/admin/sessions/{id}`                           | `getSession`             |
| GET    | `/v1/admin/check-ins/today`                         | `listTodayCheckIns`      |

## Repeat the checks

```bash
export TEST_DATABASE_URL=postgres://megatron:megatron@localhost:5432/megatron_test
npm run check
npm run test:tz
npm run test:e2e
```

Use only a disposable database: `npm test` resets its public and migration schemas.
The E2E command needs a local PostgreSQL role with `CREATEDB`; it creates a fresh database
and drops it afterward. Set `E2E_REPORT=/absolute/path/report.json` to retain its JSON output.
See [manifest.json](manifest.json) for hashes of the tested source and saved evidence.

# Notification delivery and cron

The worker, templates, cron handler, multipart receipt journal, migration `0007_notification_delivery` and regression tests are prepared in source. `npm run typecheck` passes locally. Local app execution, build, lint, regression tests and migrations passed; see [verification](api-integration.md#handoff-and-release-status). The [role workflow run](verification/2026-10-11/roles.md) confirmed queued notifications and deferred delivery without credentials. The committed OpenAPI document is regenerated and passes `npm run openapi:check`. This work does not prove deployment, mailbox delivery or compatibility with a configured provider.

## Outbox delivery

Business transactions enqueue notification IDs and display data with their purchase, invitation or activation writes. The worker handles customer invitations, voucher issue/resend, purchase rejection, voucher revocation and session activation. Retained email-login/change job types are skipped in this Google-only API.

Successful POST/PATCH/DELETE responses trigger a small background drain through `@vercel/functions` `waitUntil`. Registration happens before the response is sent. The background path is disabled under `NODE_ENV=test`; authored tests inject mock senders. Cron is the durable recovery path when background execution ends early or a lease expires. A plain Node process can also finish the promise, but still needs a scheduled cron caller.

Each claim locks one due PENDING row using `FOR UPDATE SKIP LOCKED`, increments its attempt count and commits a random lease token, expiry and first-attempt timestamp. A replaced lease fences stale workers. Delivery locks the customer and relevant purchase/voucher/session or invitation before locking the claimed job. It holds those locks through the bounded provider request so status changes, claims and revocations cannot overtake the eligibility check. Database lock/query waits have transaction-local timeouts.

Before delivery, the worker requires an active USER and matching saved recipient address. Invitations must remain unclaimed, unrevoked, unexpired and without a Google mapping. Issued/resent vouchers must remain unused with a pending or verified purchase. Rejection and revocation notices must still match their recorded state; activation notices require an active, valid session. Invitations/session deadlines must leave time for the bounded send. Obsolete jobs become SKIPPED. Ciphertexts are decrypted only while rendering the authorized email; plaintext codes/tokens never enter the outbox, retry data or logs.

The HTML templates escape names, plan titles, reasons, support text and link attributes. Times display in WAT. Invitation links use `/invite#token=...`, followed by the explicit verified Google claim contract in [admin operations](admin-operations.md). Activation emails describe the first check-in and saved plan deadline, rather than inventing a new duration or extension.

## Plunk acceptance and retry rules

Set `PLUNK_API_KEY` to a secret key and configure the verified sender/reply address in `megatron.config.ts`. With no key, cron reports `notificationsDeferred: true`, leaves mail jobs unclaimed and still performs maintenance. Production requires HTTPS; redirects are rejected. The adapter uses `/v1/send`, one recipient per request, an explicit sender and a stable hash of the outbox event key as `Idempotency-Key`. It bounds request time and response size, and does not persist secrets as contact data. See the [Plunk send contract](https://docs.useplunk.com/api-reference/public-api/sendEmail).

HTTP success alone is insufficient: the response must prove acceptance for the intended recipient. Provider errors, including embedded errors, become fixed safe codes. A reused-key conflict counts as accepted only when it identifies this send and reports an earlier 2xx result. An original request still in flight is retryable; a reused key with an unknown/5xx outcome becomes FAILED for reconciliation. No new key is automatically minted. These decisions follow [Plunk's idempotency contract](https://docs.useplunk.com/guides/idempotency).

Retries use exponential backoff and respect `Retry-After`. Defaults allow eight attempts within 23 hours of the first claim. The window stays below the hosted provider's documented 24-hour key lifetime, including the send timeout. Self-hosted providers need a compatible key lifetime and response contract. Older attempted jobs are conservatively backfilled from creation time by migration `0007`.

SENT means provider acceptance, not mailbox delivery. A provider message ID is saved when returned; conflict recovery can establish acceptance without recovering that ID. FAILED jobs remain available for reconciliation and are not blindly restarted after key expiry. Resolve an uncertain provider outcome before intentionally sending another logical notification. Re-inviting and voucher resend remain explicit admin actions with their own request keys.

## Maintenance

`GET /v1/internal/cron/run` requires `Authorization: Bearer <CRON_SECRET>` and returns no-store counts. It processes bounded batches:

- Mark ACTIVE sessions EXPIRED at their exclusive saved deadline, preserving attendance and emitting one transactional SESSION_EXPIRED event. Attendance-day sessions with a null deadline remain active between visits.
- Delete OAuth states expired more than a day ago, then older invitation/auth-session metadata only when no OAuth state still references it. Default auth retention is 30 days.
- Delete expired request keys, old rate-limit buckets and obsolete email-verification cache rows. Locked rows remain for a later pass.
- Prune committed admin events older than seven days by default. Clients reconnecting beyond retention must refetch current records.
- Clean expired unclaimed legacy upload rows and multipart object reservations, retaining a journal when storage deletion fails.
- Drain due notifications with retry, skip, failure and provider-acceptance counts.

The response includes notification sent/failed/skipped/retried counts, delivery-deferred status, session expiry, upload cleanup/failure and individual metadata deletion counts. These counts are bounded work from this invocation, not a claim that the entire backlog was drained. A failed database phase can return an error after earlier phases committed; subsequent runs remain safe.

Job limits and retention settings have validated defaults under `config.jobs`. The planned Vercel schedule is every 15 minutes. [Vercel's scheduling limits](https://vercel.com/docs/cron-jobs/manage-cron-jobs) require a compatible plan for that frequency; otherwise use an authenticated scheduler that can call the same endpoint. Production configuration and deployment remain unverified. Background tasks share the function's lifetime, as described in the [Vercel waitUntil reference](https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package).

## Receipt object journal

A multipart submission now commits a reservation before entering its business transaction or attempting the S3 PUT. The upload locks that reservation. The committed receipt reference and journal removal share a transaction. Rollback or process exit leaves the known object key available for later reconciliation.

After expiry, cleanup locks the journal row with SKIP LOCKED and checks committed `purchase_receipts` before touching storage. A committed receipt is preserved; an unreferenced object is deleted before its journal row is removed. Failed deletes keep the row for retry. Fresh or in-flight reservations are skipped. Legacy consumed uploads are preserved.

This journal covers uploads made by this implementation. Objects orphaned before journaling was introduced need a separate inventory/reconciliation pass; cron does not infer ownership from arbitrary bucket contents. Purchases, receipt history, vouchers, attendance and customer accounts are not deleted by these sweeps.

## Prepared coverage

`tests/plunk.test.ts`, `tests/notifications.test.ts`, `tests/maintenance.test.ts` and the updated purchase/HTTP suites cover mocked provider acceptance/conflicts/errors, safe errors, retry timing/window, concurrent claims, lease recovery, recipient/record validity, escaped WAT templates, transaction rollback, expiry boundaries, FK cleanup order, receipt preservation and cleanup recovery. They passed within the 193-test regression suite. All provider and storage sends in those new regression flows are mocked or explicitly deferred.

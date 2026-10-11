# Admin operations and customer invitations

These handlers, migration and regression tests are prepared in source. `npm run typecheck` passes locally. Local app execution, build, lint, regression tests and migrations passed; see [verification](api-integration.md#handoff-and-release-status). Customer lifecycle, permissions, invitations and local cron passed the [role workflow checks](verification/2026-10-11/roles.md). Notification jobs were queued; live delivery remains unverified. The committed OpenAPI document is regenerated and passes `npm run openapi:check`.

Admin dashboard subscribers use `GET /v1/admin/events`; the [SSE contract](live-updates.md) documents authentication, every named event and payload, refetch targets, replay retention and revoked access. The [frontend handoff](api-integration.md) indexes the complete set of backend integration guides.

## Lists and filters

Every list returns `{ items, nextCursor }` and accepts `order`, `limit` and `cursor`. Cursors remain bound to the admin account, operation, filters and ordering; page size may change between pages. Timestamp ordering preserves PostgreSQL microseconds, and IDs break ties. Nullable sorts place missing values last in either direction. Search treats `%`, `_` and backslashes as literal input. Date ranges are inclusive WAT dates and reversed ranges return 422.

| Endpoint | Filters and sorting |
| --- | --- |
| `GET /v1/admin/users` | Name/email/phone search, role, status, joined dates, last-purchase dates; sort by createdAt, lastPurchaseAt or name |
| `GET /v1/admin/purchases` | Customer name/email or payment-reference search, status, userId, planId, submitted/reviewed dates; sort by createdAt, submittedAt or reviewedAt |
| `GET /v1/admin/vouchers` | Status, userId, planId and issued dates; sort by issuedAt |
| `GET /v1/admin/sessions/active` | Customer name/email/phone or saved-plan-title search, userId, planId; sort by startedAt |
| `GET /v1/admin/sessions` | Same search/identity filters, EXPIRED/TERMINATED status and started dates; sort by startedAt |
| `GET /v1/admin/check-ins/today` | userId, planId and optional date; date defaults to the current WAT date; sort by checkedInAt |

Active/past sessions and customer `hasActiveSession` use saved deadlines. A stale ACTIVE row whose deadline has passed appears in expired history and does not count as remaining validity. An unfinished attendance-day plan remains active between visits. Attendance rows describe arrivals and retain their original staff member and closing time.

Purchase `hasDuplicateReceipt` checks all receipt versions, including a matching file later replaced by a unique receipt. The latest receipt's `duplicateOf` lists matches for that version. See purchase detail for evidence across its full history. Matching files are evidence for staff; the actual bank transfer still requires review.

## Customer writes

All admin writes below require session/CSRF headers and `Idempotency-Key`. Same-key retries replay the saved response; changed input returns `IDEMPOTENCY_KEY_REUSED`. Refetch detail for current state after a replay.

`POST /v1/admin/users` accepts `{ "name": "Ada", "email": "ada@example.com", "phone": "+2348000000000", "sendInvitation": true }`. Phone is optional and invitation sending defaults to true. The server creates an ACTIVE USER with unverified email and queues an invitation. `sendInvitation: false` creates the profile without queuing it. A duplicate normalized email returns `409 DUPLICATE_USER_EMAIL`; an existing account is preserved. Roles and status cannot be supplied in this body.

`GET /v1/admin/users/:id` includes `googleLinked`, a current unclaimed invitation's ID/expiry, account status/reasons and purchase dates. An expired invitation can still appear with its past expiry until replaced or cleaned. `pendingEmailChange` is retained as a null compatibility field.

`PATCH /v1/admin/users/:id` accepts name and optional nullable phone. Email, role, status and Google identity are read-only through this profile endpoint; unsupported fields return 422. Administrator identities remain managed by restricted provisioning. Customer lifecycle routes cannot edit, suspend or invite ADMIN accounts.

`POST /v1/admin/users/:id/suspend|deactivate|reactivate` requires `{ "reason": "..." }`. Suspension and deactivation revoke login sessions and unclaimed invitations. They preserve referenced purchases, vouchers and attendance, and usage deadlines continue running. Reactivation clears current inactivity reasons and requires a fresh Google login; revoked sessions are not restored. An unlinked reactivated customer needs a new invitation. Repeating an already completed status preserves the original action. A deactivated customer must be reactivated before suspension.

The transaction locks the customer before profile, lifecycle and invitation changes and commits its audit entries and admin events with the write. Suspension uses the same customer lock as receipt submission, activation and attendance.

## Invitation followed by Google sign-in

`POST /v1/admin/users/:id/invite` queues a new invitation for an active USER without Google sign-in. It revokes any earlier unclaimed invitation. Repeating its request key queues no additional invitation; a new key creates a replacement. Tokens are random, hashed for lookup and encrypted using `VOUCHER_ENCRYPTION_KEY`. API responses, audit entries, retry records and notification payloads contain invitation IDs rather than token values. Expiry defaults to seven days through `config.auth.invitationTtlDays`.

The frontend claim contract is:

1. Open the invitation in the web app. The prepared delivery template puts the token in a URL fragment, `/invite#token=<token>`, so it is kept out of HTTP request paths and referrers.
2. While signed out, extract the token and POST JSON `{ "token": "<token>", "returnPath": "/dashboard" }` to `/v1/auth/invitations/claim` with credentials. This browser endpoint requires an allowed Origin; browsers provide it automatically. Clear the fragment after extracting the token.
3. Navigate to the returned Google authorization URL. The normal browser binding, PKCE, nonce and signed ID-token checks apply.
4. The callback also locks and validates the invitation and exact USER, checks expiry/revocation/claim state, and requires the verified Google email to match the invitation's saved normalized address. It records the claim, maps the proven Google subject to that profile and issues the session atomically.

The token alone does not sign anyone in. A matching email without this invitation cannot claim an existing account through ordinary public sign-in. A subject already owned by another account is never transferred, and a profile promoted to ADMIN cannot be claimed by an invitation. Callback failures consume that OAuth state; start a new authorization URL with a still-valid invitation. A replacement invitation or suspension invalidates an already started claim. Concurrent claim callbacks have one winner.

Migration `0006_customer_invitations` adds the invitation table and OAuth-state reference. It was applied to the disposable verification databases and the dedicated local development database; deployment database migration is still required. The invitation delivery template is prepared with a fragment link; the frontend team implements its claim page against the contract above. This backend repository does not implement that page.

## Voucher resend and delivery boundary

`POST /v1/admin/vouchers/:id/resend` requires an idempotency key and queues `VOUCHER_RESENT` for an active customer with an unused voucher and pending/verified purchase. It preserves the code, records the action and emits an admin event. Different logical resend requests use different keys; repeating one key queues one job. Redeemed/revoked vouchers or inactive recipients are rejected.

The prepared [delivery worker](jobs.md) resolves referenced records again under locks, decrypts only while rendering and skips obsolete jobs. Invitation cleanup preserves OAuth-state foreign keys. Provider acceptance and actual inbox delivery remain distinct. The worker passed mocked regression coverage; the role HTTP run confirmed queued jobs remain pending when provider credentials are absent.

Regression coverage in `tests/admin.test.ts` and `tests/invitations.test.ts` covers transaction rollback, protected admin identities, replay, login revocation, nullable/microsecond/Unicode cursors, date/search filters, stale-session classification, duplicate evidence, resend jobs, invitation browser binding, Google email proof, replacement/expiry/suspension and concurrent claim. These tests passed within the 193-test regression suite; their Google provider flows use test doubles.

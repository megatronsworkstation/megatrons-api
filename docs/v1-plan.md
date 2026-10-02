# Megatron API — v1 build plan

Source: *Plan, Purchase and Check-in System — v1 specification (working draft, 1 Oct 2026)*.
Section numbers (§x.y) refer to that spec. Revised 2 Oct 2026 with business answers.

---

## 0. Decisions locked

| Topic | Answer | What we build |
|---|---|---|
| Operating schedule (§1.2) | **Mon–Sat 09:00–20:00 WAT. Sunday closed.** | Lives in the config file (§3). |
| Multi-day counting (§1.2) | **Distinct** attendance days | Option B, `ATTENDANCE_DAYS` (§4.5). Option A is not built. |
| Late hourly activation (§1.2) | **Allow** | `ALLOW_SHORTENED_WITH_ACK`: `expiresAt = min(start + duration, closing)`. Admin must acknowledge the shortened minutes. The acknowledgement is audited. |
| Unused multi-day plan blocks other vouchers | **Yes, intended** | No deadline between attendance days. Admin can `terminateSession` if needed. |
| Clients | **Web only** (for now) | HTTP-only cookie sessions + CSRF protection. No bearer tokens in v1. |
| Business config | **Config file** | Bank accounts, schedule, holidays, support contact, and policies live in a typed, validated config file, not in DB tables. |
| Email | **Plunk** | `POST https://next-api.useplunk.com/v1/send` (Bearer key, `Idempotency-Key` header supported). |
| Signup email check | **Verify before signup** | Plunk `POST /v1/verify` gates account creation (§6 below), on top of the spec's rule that accounts are created only after an OTP or magic link succeeds. |
| Admin live updates | **SSE** | `GET /v1/admin/events`, Postgres-backed (see §2). |
| Hosting | **Vercel** | Express as a single Vercel Function (Fluid compute). Vercel Cron for retries and sweeps. |
| Database | **Supabase Postgres** | Pooled (Supavisor) connection string for the app; direct connection for migrations. |
| Receipt virus scanning (§11.1) | **None in v1** | Receipts are served only through short-lived presigned GETs with `Content-Disposition: attachment` and forced content type, to the owner or admins. Magic-byte and size checks remain. |

Effects of these decisions:
- `INSUFFICIENT_TIME_BEFORE_CLOSING` only fires when there is no time left before closing.
- A check-in on Sunday, or on a configured holiday, returns `OUTSIDE_OPENING_HOURS`.

---

## 1. Stack

| Concern | Choice | Why |
|---|---|---|
| Runtime | Node 22, TypeScript strict, ESM | — |
| HTTP | **Express 5** | Async errors reach the error middleware. Runs on Vercel zero-config as a single function. |
| DB | **Supabase Postgres** | Partial unique indexes, `FOR UPDATE`, `SKIP LOCKED` |
| ORM | **Drizzle ORM** on `pg` (node-postgres) | Schema in TS → inferred types + `drizzle-kit` migrations. Raw SQL is available for locking. |
| Validation | **Zod** | One schema for validation, types, and OpenAPI |
| API docs | `@asteasolutions/zod-to-openapi` → `openapi.json`, Scalar UI at `/docs` | Generated from the same schemas |
| Files | S3-compatible private bucket (Supabase Storage S3 endpoint or R2), presigned PUT/GET | Uploads skip the function body limit (§2). |
| Email | **Plunk** via `fetch` (thin adapter; console driver in dev) | No SDK needed |
| OAuth | `arctic` (Google + Apple) | Fetch-based, runs on both hosts |
| Crypto | Web Crypto / Node `crypto`: HMAC-SHA256 for OTP, token and voucher-code hashes; AES-256-GCM for `encryptedCode` | Keys come from env |
| Time | `date-fns` + `@date-fns/tz` (`Africa/Lagos`) | All WAT logic in one module |
| Logging | `pino` (stdout JSON, no transports) with redaction | Transports use worker threads; stdout keeps it portable |
| Tests | Vitest + Supertest, real Postgres in Docker, run with `TZ=UTC` and `TZ=America/New_York` | §14 |
| IDs | UUIDv7 | Opaque and sortable for cursors |

---

## 2. Serverless constraints → design choices

Both target hosts run request-scoped functions with no always-on process. This changes four parts of the original plan.

| Constraint | Design |
|---|---|
| **Vercel request body cap is 4.5 MB** (Vercel Functions limits, updated 24 Aug 2026). Receipts can be up to 10 MB. | **Direct-to-storage upload.** Step 1: `POST /purchases/:id/receipts/upload-url` → presigned PUT to `tmp/<uuid>`. Step 2: `POST /purchases/:id/receipts {uploadId}` 🔑 → server checks size (HEAD), magic bytes, sha256 checksum, then copies to `receipts/<purchaseId>/v<n>` inside the submission flow. Unclaimed `tmp/` objects (tracked in `receipt_uploads`) are deleted by the cron task after 24 h. This matches §3.2, which allows temporary storage first. **No multipart parsing in the API.** |
| No background worker process | Notification jobs are still written in the business transaction (§3.2). Two senders: (a) after commit, a best-effort send via `waitUntil` (`@vercel/functions`); (b) Vercel Cron hitting `GET /internal/cron/run` (`Authorization: Bearer $CRON_SECRET`) for retries, the expiry sweeper, and request-key cleanup. Check the Vercel Cron frequency your plan allows; more frequent cron only speeds up retries. |
| Admin needs live updates (SSE) | Vercel streams Node responses, but connections end at the function max duration (300 s Hobby, 800 s Pro) and instances share no memory. So **Postgres is the broker**: `admin_events` rows are written in the same transaction as the action. `GET /v1/admin/events` polls every ~2 s and closes at ~270 s, and `EventSource` reconnects with `Last-Event-ID`. Rows are delivered in order of transaction id, and only once every earlier transaction has finished, so late commits are never skipped and rolled-back actions never appear. No Redis. (Supabase Realtime was the alternative, but it would need Supabase JWTs minted for our cookie sessions.) |
| No in-memory state across instances | Rate limits use a Postgres fixed-window table (`rate_limits`). OAuth state lives in the DB. |
| DB connections | Supabase pooled connection string (transaction mode), small `pg.Pool` (max ≈ 5), behind one `getDb()` factory. Migrations use the direct connection. Transactions use `SELECT … FOR UPDATE` on a single connection, which works with transaction-mode pooling. |
| No virus scanning (decided) | Receipts are only served through short-lived presigned GETs with `Content-Disposition: attachment` and a forced content type, and only to the owner or an admin. |

Entrypoints: `src/create-app.ts` (Express app, no listen), `src/server.ts` (local dev), `src/index.ts` (Vercel default export).

---

## 3. Config file

`megatron.config.ts` at the repo root is validated by Zod at boot (a bad config fails the deploy, not a request). Secrets stay in env.

```ts
export default defineConfig({
  timezone: 'Africa/Lagos',
  schedule: {
    weekly: {
      mon: { open: '09:00', close: '20:00' },
      tue: { open: '09:00', close: '20:00' },
      // … wed–sat
      sun: 'closed',
    },
    overrides: [
      // { date: '2026-12-25', closed: true },
      // { date: '2026-12-24', open: '09:00', close: '16:00' },
    ],
  },
  dayCountingMode: 'ATTENDANCE_DAYS',
  lateHourlyPolicy: 'ALLOW_SHORTENED_WITH_ACK',
  paymentDestinations: [
    { id: 'gtb-main', bank: '…', accountName: '…', accountNumber: '…', active: true },
  ],
  support: { email: '…', phone: '…', whatsapp: '…' },
  email: { from: { name: 'Megatron', email: 'no-reply@…' }, signupCheck: { blockDisposable: true, failOpen: true } },
  auth: { challengeTtlMin: 10, otpLength: 6, maxOtpAttempts: 5, resendIntervalSec: 60, sessionTtlDays: 30 },
  uploads: { maxBytes: 10 * 1024 * 1024, types: ['image/jpeg', 'image/png', 'application/pdf'] },
  pagination: { default: 20, max: 100 },
  requestKeyTtlDays: 7,
});
```

- **Destination ids are stable strings** (e.g. `gtb-main`). Purchases keep a full payment snapshot, so removing an account from config never breaks history. Never reuse an old id for a different account.
- **Schedule changes need a redeploy.** Every check-in stores the closing time it used (`closing_at_used`, §4.7), so past records stay correct after a change.

---

## 4. Data model (Drizzle)

All timestamps are `timestamptz` (UTC). Business dates are `date` (WAT). Money is `bigint` kobo. Enums are Postgres enums.

| Table | Notable constraints |
|---|---|
| `users` (§5.1) | `email_normalized` UNIQUE; `type`, `status`; denormalized `last_purchase_at`, `last_verified_purchase_at` |
| `auth_accounts` (§5.2) | UNIQUE(`provider`, `provider_account_id`) |
| `auth_sessions` (§5.3) | UNIQUE(`token_hash`) |
| `auth_challenges` (§5.4) | `purpose`, `new_email`; UNIQUE(`magic_link_token_hash`) |
| `oauth_states` | `state_hash`, PKCE verifier, `intent` LOGIN/LINK, `user_id?`, `return_path`, `expires_at` |
| `plans` (§5.5) | partial UNIQUE(`normalized_title`) WHERE ACTIVE; CHECK price>0, duration>0; CHECK DAYS ⇒ mode NOT NULL |
| `perks`, `plan_perks` (§5.6) | UNIQUE key, UNIQUE normalized label; PK(plan, perk) |
| `purchase_sessions` (§5.7) | snapshots jsonb; `payment_reference` UNIQUE; `verified_payment_destination_id` text (config id); partial UNIQUE(destination, verified ref) WHERE VERIFIED |
| `purchase_receipts` (§5.8) | UNIQUE(`purchase_session_id`, `version`) |
| `receipt_uploads` | pending presigned uploads: `id`, `user_id`, `purchase_session_id`, `tmp_key`, `expires_at`, `consumed_at` |
| `vouchers` (§5.9) | UNIQUE(`purchase_session_id`), UNIQUE(`code_hash`) |
| `usage_sessions` (§5.10) | UNIQUE(`voucher_id`); **partial UNIQUE(`user_id`) WHERE ACTIVE** |
| `check_ins` (§5.11) | UNIQUE(`usage_session_id`, `business_date`); `closing_at_used` |
| `admin_actions` (§5.12) | `changes` jsonb |
| `notification_jobs` (§5.13) | UNIQUE(`event_key`) (also sent to Plunk as its `Idempotency-Key`) |
| `request_keys` (§5.13) | PK(`actor_id`, `operation`, `key`); stored response |
| `rate_limits` | PK(`bucket`, `window_start`), `count` |
| `admin_events` | `bigserial` id + writing `tx_id`; feeds the SSE stream; pruned by cron |
| `email_verifications` | cache of Plunk verify results by `email_normalized`, `checked_at` (24 h TTL) |

The schedule, settings and payment-destination tables from the earlier draft are gone; that data lives in the config file now.

Activation rule: inside the confirm transaction, any ACTIVE session past its deadline is marked EXPIRED **before** the insert. Otherwise the partial unique index would wrongly block the new session (§3.5, §14).

---

## 5. REST mapping

Base `/v1`. 🔑 = `Idempotency-Key` header required. Lists return `{ items, nextCursor }`. Errors return `{ code, message, fieldErrors?, requestId }`.

**Auth & profile:** `POST /auth/email/request` · `POST /auth/email/magic-link` · `POST /auth/email/otp` · `GET /auth/oauth/:provider/url` · `GET|POST /auth/oauth/:provider/callback` · `POST /auth/logout` · `GET /me` · `PATCH /me` · `POST /me/email`

**Customer:** `GET /plans` (public) · `POST /purchases` 🔑 · `POST /purchases/:id/receipts/upload-url` · `POST /purchases/:id/receipts` 🔑 · `GET /me/purchases` · `GET /me/purchases/:id` · `GET /me/purchases/:id/receipts/:rid/url` · `GET /me/vouchers` · `GET /me/vouchers/:idOrCode` · `GET /me/sessions/active` · `GET /me/sessions`

**Admin (`/admin`, ADMIN only):**
- Users: `GET /users` · `POST /users` · `PATCH /users/:id` · `GET /users/:id` · `POST /users/:id/suspend|reactivate|deactivate`
- Plans: `GET /plans` · `POST /plans` · `PATCH /plans/:id` · `POST /plans/:id/archive|restore`
- Perks: `GET /perks` · `POST /perks` · `PATCH /perks/:id` · `DELETE /perks/:id`
- Purchases: `GET /purchases` · `GET /purchases/:id` · `GET /purchases/:id/receipts/:rid/url` · `POST /purchases/:id/reject` 🔑
- Check-in: `GET /check-in/:voucherIdOrCode` · `POST /check-in/confirm` 🔑
- Vouchers: `GET /vouchers` · `GET /vouchers/:idOrCode` · `POST /vouchers/:id/resend` · `POST /vouchers/:id/revoke` 🔑
- Sessions: `GET /sessions/active` · `GET /sessions` · `GET /sessions/:id` · `POST /sessions/:id/check-in` 🔑 · `POST /sessions/:id/terminate` 🔑 · `GET /check-ins/today`
- Config (read-only): `GET /config` (schedule, payment destinations, policies; secrets excluded)

**Internal:** `GET /internal/cron/run` (Vercel Cron, bearer secret)

**Live:** `GET /admin/events` (SSE)

---

## 6. Email verification before signup

There are two gates, and both must pass before a `users` row exists:

1. **Deliverability check (Plunk `/v1/verify`)** runs on `requestEmailLogin`, admin `addUser`, and email change. The request is rejected with `VALIDATION_ERROR` (field `email`) when the result has `valid: false`, `hasMxRecords: false`, or `isDisposable: true`. If `suggestedEmail` is set, it's returned as a hint ("Did you mean …?").
   - The check runs for **every** address, known or unknown. Otherwise the error would reveal which emails have accounts, which §6.1 forbids.
   - Results are cached for 24 h in `email_verifications` to limit Plunk calls and slow abuse.
   - **Fail-open** by default: if Plunk is down, log it and continue, so login doesn't go down with Plunk. This can be switched in config.
   - Aliases and plus-addressing are allowed, because Apple "Hide My Email" relay addresses are aliases.
2. **Ownership proof (spec §6.1)**: the account is created only after the OTP or magic link succeeds. Google/Apple sign-in relies on the provider's verified email claim.

---

## 7. Milestone 1 — current scope

*"Scaffold express project, set up API endpoints, schema, types, API docs"*

1. **Scaffold:** TS/ESM, Express 5, `app.ts` / `server.ts` / `index.ts` entrypoints, env + config validation, pino, request id, helmet, CORS allowlist (web origin), JSON limit, ESLint/Prettier, `docker-compose` (Postgres, MinIO standing in for object storage, Mailpit), and scripts (`dev`, `build`, `typecheck`, `db:generate`, `db:migrate`, `db:seed`, `test`, `openapi:export`).
2. **Schema:** every table in §4 with enums, FKs, uniques, partial indexes and CHECKs. First migration. Seed script creates the bootstrap admin from env, plus sample plans and perks.
3. **Types:** Drizzle row types, Zod DTOs per module, a shared `ErrorCode` union, and a public-DTO mapping layer (hash and secret columns can never be serialized).
4. **Endpoints:** every route in §5 registered with auth/role guards and Zod validation. Unbuilt handlers return `501 NOT_IMPLEMENTED`.
5. **API docs:** every route documented with request, responses, error codes and auth. `/docs` + `/openapi.json` are live, and the committed `openapi.json` is checked in CI.
6. **Working plumbing:** error handler, cursor pagination, idempotency middleware, WAT time + schedule module (reads config), audit writer, `getDb()` factory. Each has tests.
7. **Done when:** `docker compose up && npm run db:migrate && npm run dev` serves complete docs, and lint, typecheck and tests pass.

---

## 7a. M1 status

Done (2 Oct 2026): scaffold, full schema (20 tables, 2 migrations), config file, all 59 operations routed, validated and documented, working plumbing (errors, auth guards, origin check, pagination, idempotency, WAT time, audit, admin SSE stream), seed script, CI, 39 tests. Implemented handlers: health, info, getMe, logout, admin config, admin events. Everything else returns 501 until its milestone.

## 8. Remaining v1 milestones

| # | Milestone | Contents | Spec |
|---|---|---|---|
| **M2** | Auth | Plunk verify gate + email challenge (OTP + magic link on one challenge, 10 min, 5 attempts, 60 s resend), DB rate limits, cookie sessions + CSRF (`Origin` check + double-submit token), logout, Google/Apple with state + PKCE, account linking (`ACCOUNT_LINK_REQUIRED`), email change, guards for suspended/deactivated accounts, Plunk email adapter | §6 |
| **M3** | Catalog | Plans CRUD/archive/restore, inline perk creation in a single transaction, perk archive with `PERK_IN_USE`, public `listPlans` | §5.5–5.6, §9.2–9.3 |
| **M4** | Purchase → voucher | startPurchase (snapshot + payment ref from config), presigned upload + submit flow, receipt versions, voucher code gen and encryption, notification job, customer purchase/voucher views, presigned receipt GETs with ownership checks | §3.1–3.3, §5.7–5.9, §11.1 |
| **M5** | Check-in core | `getCheckInDetails`; the `confirmAndCheckIn` transaction (lock user → purchase → voucher, expire stale sessions, check receipt version, amount, reference uniqueness, opening hours and shortened-time ack); `rejectPurchase`, `revokeVoucher`, `checkInExistingSession` (day increment + final-day expiry), `terminateSession` | §3.4–3.8, §4, §10.2 |
| **M6** | Sessions & admin ops | `getActiveSession` progress copy + `serverNow`, past sessions, all admin lists and filters, user add/update/suspend/reactivate/deactivate, resend voucher | §4.6, §9 |
| **M7** | Jobs & cron | `waitUntil` sender, cron endpoint (retries with backoff, expiry sweep, request-key, rate-limit and admin-event cleanup), emit `admin_events` from every write in M4–M6, email templates (voucher issued, rejected, revoked, activated, email changed, login) | §11.2, §4.7 |
| **M8** | Hardening & deploy | Full §14 acceptance suite (including concurrent-activation tests), timezone-boundary tests, log-redaction review, Vercel deploy + Vercel Cron, backup/restore runbook | §10, §11.3, §14 |

Order: M1 → M2 → M3 → M4 → M5 → M6, with M7 alongside M4 and M5. M5 carries the most risk.

---

## 9. Rules pinned in code

- Access is allowed only while `now < expiresAt`. Every check recomputes this from saved deadlines; stored `status` alone is never trusted.
- Business date = WAT `yyyy-MM-dd` from server time. Closing for a date = override, else the weekly entry. If the date is closed → `OUTSIDE_OPENING_HOURS`.
- Attendance-day check-in: the first check-in on a new date increments `days_used`. When `days_used == duration`, `expires_at` is set to that day's closing time. A repeat check-in on the same date returns the existing row.
- Idempotency: the request-key row is written in the same transaction as the business write. Same key with different content → `409 IDEMPOTENCY_KEY_REUSED`.
- Payment reference uniqueness is enforced by a DB constraint, and a lost race is reported as `PAYMENT_ALREADY_USED`.
- Customer queries are scoped by `user_id` inside the query itself, so another customer's records return 404.

---

## 10. Open items

All business decisions are answered. Remaining setup, owned by the team:
- Supabase project, connection strings (pooled + direct), and storage bucket credentials.
- Domain (affects cookie scope between web app and API).
- Support contact details, bank accounts, and the Plunk sender address in `megatron.config.ts`.

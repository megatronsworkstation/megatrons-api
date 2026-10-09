# Megatron API — v1 build plan

Source: *Plan, Purchase and Check-in System — v1 specification (working draft, 1 Oct 2026)*.
Section numbers (§x.y) refer to that spec. Revised 2 Oct 2026 with business answers.

Authentication scope updated 9 Oct 2026: **Google only**, following the Phase A changes on `main` and the confirmed product direction. Email OTP, magic links, Apple sign-in, and email-change challenges are outside the current scope. See [authentication.md](authentication.md) for the current contract. M1 status below is a historical snapshot.

Catalog scope follows the 8 Oct refactor on `main`: perks are comma-separated text shared by the four plan types. See [catalog.md](catalog.md) for current routes, validation and pagination.

Receipt transport follows the 6 Oct Phase B change on `main`: one multipart `file` field, bounded to `min(config.uploads.maxBytes, 4,000,000)` bytes. The direct-upload route from the original draft is superseded. See [purchases.md](purchases.md) for the current contract and required bank-review fields.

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
| Email | **Plunk for business notifications** | Invitation, voucher, purchase and session delivery is prepared in M7; provider verification remains deferred. Login does not send an email. |
| Signup | **Google verified identity** | A valid Google ID token proves ownership before account creation (§6 below). |
| Admin live updates | **SSE** | `GET /v1/admin/events`, Postgres-backed (see §2). |
| Hosting | **Vercel** | Express as a single Vercel Function (Fluid compute). Vercel Cron for retries and sweeps. |
| Database | **Supabase Postgres** | Pooled (Supavisor) connection string for the app; direct connection for migrations. |
| Receipt virus scanning (§11.1) | **None in v1** | Receipts are served only through short-lived presigned GETs with `Content-Disposition: attachment` and forced content type, to the owner or admins. Magic-byte and size checks remain. |

Effects of these decisions:
- Late hourly activation under `ALLOW_SHORTENED_WITH_ACK` requires acknowledgement of the current granted whole minutes. At closing, access returns `OUTSIDE_OPENING_HOURS`; the optional `BLOCK_LATE_ACTIVATION` policy rejects shortened activation with `INSUFFICIENT_TIME_BEFORE_CLOSING`.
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
| API docs | `zod-openapi` → `openapi.json`, Scalar UI at `/docs` | Generated from the same schemas |
| Files | S3-compatible private bucket, signed server-side PUT and presigned GET | Current multipart uploads are capped at 4,000,000 bytes; downloads require ownership or admin access. |
| Email | **Plunk** via `fetch` (thin adapter; console driver in dev) | No SDK needed |
| OAuth | Google OpenID Connect via `fetch` and Node crypto | Authorization code + S256 PKCE; verified ID-token signature, claims and nonce |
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
| Multipart requests must fit the host body limit. | The current transport sends one `file` field to `POST /purchases/:id/receipts` 🔑. The effective file cap is 4,000,000 bytes or the lower configured ceiling, leaving space for multipart framing. The server validates content type against magic bytes, hashes the file and uploads it privately before committing the receipt, voucher, notification and SSE event. Rollback cleanup checks for a committed receipt before deleting an uploaded object. |
| No background worker process | Notification jobs are still written in the business transaction (§3.2). Two senders: (a) after commit, a best-effort send via `waitUntil` (`@vercel/functions`); (b) Vercel Cron hitting `GET /internal/cron/run` (`Authorization: Bearer $CRON_SECRET`) for retries, the expiry sweeper, and request-key cleanup. Check the Vercel Cron frequency your plan allows; more frequent cron only speeds up retries. |
| Admin needs live updates (SSE) | Vercel streams Node responses, but connections end at the function max duration (300 s Hobby, 800 s Pro) and instances share no memory. So **Postgres is the broker**: `admin_events` rows are written in the same transaction as the action. `GET /v1/admin/events` polls every ~2 s and closes at ~270 s, and the same `EventSource` reconnects with `Last-Event-ID` to resume retained events. History defaults to seven days; refetch current records on every connection/reconnection because this feed has no initial snapshot or retention-gap signal. The complete frontend-facing contract is in [live-updates.md](live-updates.md). Rows are delivered in order of transaction id, and only once every earlier transaction has finished, so late commits are never skipped and rolled-back actions never appear. No Redis. (Supabase Realtime was the alternative, but it would need Supabase JWTs minted for our cookie sessions.) |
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
- **Schedule changes need a redeploy.** Every check-in stores the closing time it used (`closing_at`, §4.7), so past records stay correct after a change.

---

## 4. Data model (Drizzle)

All timestamps are `timestamptz` (UTC). Business dates are `date` (WAT). Money is `bigint` kobo. Enums are Postgres enums.

| Table | Notable constraints |
|---|---|
| `users` (§5.1) | `email_normalized` UNIQUE; `type`, `status`; denormalized `last_purchase_at`, `last_verified_purchase_at` |
| `auth_accounts` (§5.2) | UNIQUE(`provider`, `provider_account_id`) |
| `auth_sessions` (§5.3) | UNIQUE(`token_hash`) |
| `oauth_states` | Hashed state + browser binding, PKCE verifier, nonce, `intent` LOGIN/LINK, bound user/session for LINK, return path, expiry and single-use consumption |
| `customer_invitations` | Hashed lookup + encrypted token, bound USER/email, expiry, claim/revocation time; one unclaimed/unrevoked invitation per customer; OAuth state references the invitation |
| `plans` (§5.5) | partial UNIQUE(`normalized_title`) WHERE ACTIVE; CHECK price>0, duration>0; mode required for multi-day plans and null for hourly plans |
| `plan_types` (current catalog) | UNIQUE `name`: BASIC, VIP, CONFERENCE, ADDON; shared comma-separated perk text |
| `purchase_sessions` (§5.7) | snapshots jsonb; `payment_reference` UNIQUE; `verified_payment_destination_id` text (config id); partial UNIQUE(destination, verified ref) WHERE verified reference is not null, retained after cancellation |
| `purchase_receipts` (§5.8) | UNIQUE(`purchase_session_id`, `version`) |
| `receipt_uploads` | Retained from the original direct-upload draft; the current multipart flow does not use it |
| `receipt_object_reservations` | Durable key journal committed before multipart PUT and removed with the receipt commit; expiry cleanup preserves referenced or in-flight objects |
| `vouchers` (§5.9) | UNIQUE(`purchase_session_id`), UNIQUE(`code_hash`) |
| `usage_sessions` (§5.10) | UNIQUE(`voucher_id`); **partial UNIQUE(`user_id`) WHERE ACTIVE** |
| `check_ins` (§5.11) | UNIQUE(`usage_session_id`, `business_date`); `closing_at` |
| `admin_actions` (§5.12) | `changes` jsonb |
| `notification_jobs` (§5.13) | UNIQUE(`event_key`); stable provider-key hash, fenced lease, first-attempt retry window, safe outcome/error and optional provider acceptance ID |
| `request_keys` (§5.13) | PK(`actor_id`, `operation`, `key`); stored response |
| `rate_limits` | PK(`bucket`, `window_start`), `count` |
| `admin_events` | `bigserial` id + writing `tx_id`; feeds the SSE stream; pruned by cron |
| `email_verifications` | Legacy table retained for compatibility; Google authentication does not use it |

The schedule, settings and payment-destination tables from the earlier draft are gone; that data lives in the config file now.

Activation rule: inside the confirm transaction, any ACTIVE session past its deadline is marked EXPIRED **before** the insert. Otherwise the partial unique index would wrongly block the new session (§3.5, §14).

---

## 5. REST mapping

Base `/v1`. 🔑 = `Idempotency-Key` header required. Lists return `{ items, nextCursor }`. Errors return `{ code, message, fieldErrors?, requestId }`.

**Auth & profile:** `GET /auth/oauth/google/url` · `GET /auth/oauth/google/callback` · `GET /auth/csrf` · `POST /auth/logout` · `GET /me` · `PATCH /me`

**Customer:** `GET /plans` (public) · `POST /purchases` 🔑 · `POST /purchases/:id/receipts` 🔑 (multipart) · `GET /me/purchases` · `GET /me/purchases/:id` · `GET /me/purchases/:id/receipts/:rid/url` · `GET /me/vouchers` · `GET /me/vouchers/:idOrCode` · `GET /me/sessions/active` · `GET /me/sessions`

**Admin (`/admin`, ADMIN only):**
- Users: `GET /users` · `POST /users` 🔑 · `PATCH /users/:id` 🔑 · `GET /users/:id` · `POST /users/:id/invite` 🔑 · `POST /users/:id/suspend|reactivate|deactivate` 🔑
- Plans: `GET /plans` · `GET /plans/:id` · `POST /plans` · `PATCH /plans/:id` · `POST /plans/:id/archive|restore`
- Type perks: `GET /types` · `PATCH /types/:id`
- Purchases: `GET /purchases` · `GET /purchases/:id` · `GET /purchases/:id/receipts/:rid/url` · `POST /purchases/:id/verify` 🔑 · `POST /purchases/:id/reject` 🔑
- Check-in: `GET /check-in/:voucherIdOrCode` · `POST /check-in/confirm` 🔑
- Vouchers: `GET /vouchers` · `GET /vouchers/:idOrCode` · `POST /vouchers/:id/resend` 🔑 · `POST /vouchers/:id/revoke` 🔑
- Sessions: `GET /sessions/active` · `GET /sessions` · `GET /sessions/:id` · `POST /sessions/:id/check-in` 🔑 · `POST /sessions/:id/terminate` 🔑 · `GET /check-ins/today`
- Config (read-only): `GET /config` (schedule, payment destinations, policies; secrets excluded)

**Internal:** `GET /internal/cron/run` (Vercel Cron, bearer secret)

**Live:** `GET /admin/events` (SSE)

---

## 6. Google authentication

Accounts are created only after validating Google's ID-token signature, issuer, client audience, expiry, nonce and verified email. Google `sub` is the stable identity; the email address is profile data. New public accounts are always USERs, with a null name until profile completion.

Staff can create an unverified USER profile and queue an invitation. `POST /auth/invitations/claim` starts browser-bound Google sign-in using the invitation token in the JSON body. The callback requires that token's active invitation, the exact bound USER and a verified Google email matching its saved address. Tokens cannot authenticate by themselves or grant admin roles. Name/phone edits remain available to staff; email and provider identity are read-only in the admin API.

State is single-use and bound to the browser that started sign-in. The authorization code is exchanged with S256 PKCE. The database holds the hashes of the state and browser binding. Concurrent callbacks cannot consume a state twice or create duplicate identities.

Matching an existing email does not merge identities. An unmapped identity returns `ACCOUNT_LINK_REQUIRED`. LINK requires an active session, a signed CSRF token, proof of Google ownership, and a still-active initiating session at callback time. Unlinked USER accounts use an explicit invitation followed by verified Google sign-in. ADMIN identities require restricted provisioning.

Cookie-authenticated writes require an allowed Origin and a signed double-submit token bound to the current session. `GET /auth/csrf` sets the token cookie and returns the token for the frontend. Logout clears both cookies and revokes the session. Admin provisioning remains a restricted seed operation.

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
| **M2** | Google auth | Google verified identity, browser-bound single-use state + PKCE, DB rate limits, cookie sessions + signed CSRF tokens, logout, explicit account linking, inactive-account guards, profile completion, Google-aware admin provisioning. Source and regression coverage prepared; runtime execution deferred; typecheck and OpenAPI drift checks pass. | §6, current Google-only scope |
| **M3** | Catalog | Public/admin filters and scoped cursor pagination, admin plan detail, create/update/archive/restore, shared plan-type perks, locked merged validation, active-title conflict handling, atomic audit + SSE events. Source and regression coverage prepared; runtime execution deferred; typecheck and OpenAPI drift checks pass. | §5.5, current plan-type scope |
| **M4** | Purchase → voucher | Idempotent purchase creation with config + plan/perk snapshots, bounded multipart uploads to private S3 storage, locked receipt versions, stable encrypted voucher codes, notification outbox, customer purchase/voucher lists and details, authorized receipt downloads, admin detail with duplicate-file evidence, explicit bank verification and atomic rejection. Source and regression coverage prepared; local execution and provider verification deferred. | §3.1–3.3, §5.7–5.9, §11.1, current multipart scope |
| **M5** | Check-in core | Read-only eligibility + proposed access; locked, idempotent bank verification/redemption/activation/first attendance; stale-session expiry; WAT opening/closing and current shortened-time acknowledgement; attendance days counted once per visited date with final-day expiry; termination and unused-voucher cancellation; shared code-route rules; admin session/voucher detail and history. Customer active progress and scoped session history are also prepared. Source and regression coverage prepared; runtime execution deferred; typecheck and OpenAPI drift checks pass. | §3.4–3.8, §4, §10.2 |
| **M6** | Admin ops | Customer, purchase, voucher, active/past session and WAT attendance lists with scoped cursors, exact timestamps, literal searches, nullable ordering and date filters; locked customer create/profile/status changes; login/invitation revocation; Google-only invitation claim for staff-created USERs; voucher resend outbox, audit and SSE. Migration and regression coverage prepared; local execution and delivery verification deferred. | §4.6, §9, current Google-only invitation scope |
| **M7** | Jobs & cron | Single-recipient Plunk adapter with evidenced acceptance/conflict handling; fenced leases, bounded backoff and provider-key retry window; `waitUntil` background drain; authenticated cron for expiry and metadata retention; delivery-time record validity; escaped WAT templates; durable multipart receipt journal and conservative object cleanup. Migration and regression coverage prepared; runtime execution, live providers and scheduler configuration deferred; typecheck and OpenAPI drift checks pass. | §11.2, §4.7, current Google-only invitation scope |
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

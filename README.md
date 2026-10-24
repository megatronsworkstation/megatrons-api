# megatrons-api

Plan purchase, voucher and check-in API: Express 5, TypeScript, Drizzle ORM, Postgres (Supabase), deployed to Vercel.

- Build plan and scope: [docs/v1-plan.md](docs/v1-plan.md)
- API docs: `http://localhost:4000/docs` (Scalar), raw spec at `/openapi.json` and in [openapi.json](openapi.json)
- Business settings (hours, bank accounts, policies): [megatron.config.ts](megatron.config.ts)

## Local setup

Requires Node 22+ and Postgres 16+ (local install, or `docker compose up -d postgres`).

```bash
npm install
cp .env.example .env          # then fill in secrets
npm run db:migrate
npm run db:seed:sample        # bootstrap admin (BOOTSTRAP_ADMIN_EMAIL) + sample plans
npm run dev                   # http://localhost:4000/docs
```

Tests use a separate database (`TEST_DATABASE_URL`, default `postgres://megatron:megatron@localhost:5432/megatron_test`), which is reset from migrations on every run:

```bash
npm test
npm run test:tz               # WAT date logic under other process timezones
npm run check                 # typecheck + lint + openapi drift + tests (what CI runs)
```

## Layout

```
megatron.config.ts      business config (validated at boot)
src/create-app.ts       Express app      src/index.ts   Vercel entry   src/server.ts  local server
src/config/             env + config schemas
src/db/schema/          Drizzle tables (source of truth) → drizzle/ migrations
src/http/               route definition helper (routing + validation + OpenAPI), shared schemas
src/lib/                errors, WAT time, crypto, pagination, idempotency, audit
src/middleware/         auth, origin check, request id, errors
src/modules/*/          endpoints by area (schemas.ts + routes.ts)
```

Every endpoint is declared once with `api.route({...})`. That one definition registers the Express route, validates params/query/body, strips unknown response fields, and generates its OpenAPI entry. Endpoints without a `handler` are documented and validated but return `501 NOT_IMPLEMENTED`.

## Database changes

Edit `src/db/schema/*`, then:

```bash
npm run db:generate -- --name <change>
npm run db:migrate
```

Migrations use `DATABASE_DIRECT_URL` (Supabase direct connection). The app uses `DATABASE_URL` (Supabase pooled, transaction mode).

## Deploying (Vercel)

- Set the env vars from `.env.example` in the Vercel project. Generate secrets with `openssl rand -base64 48` (HASH_SECRET) and `openssl rand -base64 32` (VOUCHER_ENCRYPTION_KEY).
- `vercel.json` schedules `GET /v1/internal/cron/run`; Vercel sends `Authorization: Bearer $CRON_SECRET`.
- Run `npm run db:migrate` against production before deploying schema-dependent code.
- Provision the first admin with `npm run db:seed` (BOOTSTRAP_ADMIN_EMAIL), or sign in with Google as that email. Make other existing accounts staff with `POST /v1/admin/users/:id/role`; admins are never created through public signup.
- `API_URL` must be the public URL that Google redirects back to (the Google client's authorized redirect URI is `${API_URL}/v1/auth/oauth/google/callback`). `getOAuthURL` sends the browser through `${API_URL}/v1/auth/oauth/google/authorize` first, so the sign-in state is bound to a cookie on that same origin.
- `WEB_ORIGINS` lists both apps (customer and staff). OAuth only returns to these origins.
- Sign-in handover: the app makes a verifier (32 random bytes, base64url), keeps it in an httpOnly
  cookie on its own origin, and sends `handoverChallenge = base64url(SHA-256(verifier))` to
  `GET /v1/auth/oauth/google/url`. After Google the browser lands on
  `<app>/auth/callback?code=…&returnPath=…`. The app's server posts `{ code, verifier }` to
  `POST /v1/auth/handover` and sets the returned `token` as its session cookie. Codes are
  single-use, last two minutes and only work with that verifier; no session token is ever in a URL.
  Deploy the API and both apps back to back: existing sessions keep working, only sign-ins in the
  gap fail.
- Realtime broadcasts use Supabase's `realtime.send` from the database, on private channels. Apps
  get a one-hour token from `GET /v1/realtime/token` (signed with `SUPABASE_JWT_SECRET`), pass it to
  supabase-js as `accessToken` and join with `{ config: { private: true } }`. Migration 0014's
  policies on `realtime.messages` let customers read `customer:<their id>` and staff read
  `admin:events`; nobody can send. Without `realtime.send` (plain Postgres) broadcasts are skipped;
  `GET /v1/admin/events` and `GET /v1/me/events` still stream the same events from the database.

## Verification

```bash
export TEST_DATABASE_URL=postgres://megatron:megatron@localhost:5432/megatron_test
npm run check                 # typecheck, lint, openapi drift, handler check, tests
npm run test:tz
npm run test:e2e
npm run handlers:check        # fails if any operationId has no handler (would return 501)
```

Use a disposable database whose name contains a `test` segment. Tests reset that database;
`DATABASE_URL` and `.env` are never used as the test reset target. The E2E command needs
local Postgres and a database role with `CREATEDB`; it creates a fresh database, migrates it,
serves the compiled app in a child process, verifies customer/admin HTTP workflows, and
drops the database afterward. Set `E2E_REPORT` to choose the JSON report path (default:
`/tmp/megatron-main-e2e.json`).

Every operation has a handler (`npm run handlers:check`). Receipt uploads persist in a private
S3-compatible bucket, with authorized, short-lived download links. The E2E runner starts local
storage and mail acceptance fixtures and verifies the full flow, including downloaded bytes.
See the [completed verification report](docs/verification/2026-10-16/completed/main.md) for
results and the boundary between local fixtures and live provider verification.

## Receipt storage and queued mail

Apply migrations `0008_complete-main-workflows.sql`, `0009_desk-sales.sql`,
`0010_receipt-reviews.sql`, `0011_receipt-purge.sql`, `0012_plan-icons.sql`,
`0013_auth-handover.sql` and `0014_realtime-private.sql` with `npm run db:migrate` before starting
this version.

`RECEIPT_STORAGE` picks the store: `s3` (any S3-compatible bucket, including Supabase's S3 endpoint)
or `supabase` (Supabase Storage via supabase-js, with `SUPABASE_URL`, the server-only
`SUPABASE_SERVICE_ROLE_KEY` and a private `SUPABASE_RECEIPTS_BUCKET`). When it is set, the chosen
driver's settings are required at startup. 0008 is passing-tests' former 0006, renumbered
to run after main's 0006/0007; it is guarded, so a database that already applied the old file is
fine. Configure the private bucket with the `S3_*` settings in `.env.example`.
Keep public access blocked and grant the service identity only object read/write/delete access
to `receipts/*`. Use HTTPS for deployed storage endpoints. Multipart files are limited to
4 MiB so the full request fits the hosting body limit. The file field is `receipt` (what the
customer app sends) or `file`. JPEG, PNG and PDF signatures are checked against the declared type;
missing storage configuration or a failed PUT fails the purchase rather than accepting metadata
without a file. Existing receipts previously created without stored bytes need to be uploaded again.

A rejected order takes a new receipt (`POST /v1/purchases/:id/receipts`): the whole order goes
back to `PENDING_VERIFICATION` with a new receipt version and the rejection reason is cleared from
the purchase. Each receipt version keeps the review it got (`receipts[].review` in admin views,
backfilled by 0010), so earlier rejections stay visible. Verified and cancelled orders are locked.

Receipt download routes check purchase ownership (or admin access) before returning a signed
attachment URL. Links expire after the configured download TTL, capped at 15 minutes. Treat
these links as temporary bearer credentials. Failed and ambiguous uploads have a durable cleanup
journal; cron deletes only expired objects that no committed receipt references.

Customer invitations, verified email changes, payment rejection and activation notices enter
an outbox in the business transaction. Configure `PLUNK_API_KEY` and the sender in
`megatron.config.ts` to enable delivery. Successful writes schedule a bounded background drain;
`GET /v1/internal/cron/run` with the cron bearer secret recovers pending work, expires sessions,
and cleans expired metadata/uploads. Missing mail credentials leave jobs pending and return
`notificationsDeferred: true`. Delivery uses stable provider idempotency keys and recoverable
leases. The existing daily Vercel cron is retained; use a more frequent authorized scheduler
if faster recovery after an interrupted background task is required.

An admin email edit remains in `pendingEmailChange` until the recipient follows the emailed
link. The frontend `/auth/email-change?token=...` page must submit that token to
`POST /v1/auth/email-change/confirm`. Confirmation consumes the token once, revokes prior
sessions and linked identities, and requires Google sign-in with the new email. Suspension and
deactivation also revoke logins while preserving purchases and attendance history.

## Business settings and day counting

`PATCH /v1/admin/config` edits opening hours, date overrides, payment destinations, the late
hourly policy and support contacts. They are stored in `app_settings`, validated with the same
rules as `megatron.config.ts`, and every instance re-reads them within 30 seconds. Multi-day
passes count only the days the customer comes in; `ATTENDANCE_DAYS` is the only mode and is not
a setting. Plans saved earlier as `CONSECUTIVE_DAYS` still read back that way, count visits, and
move to `ATTENDANCE_DAYS` when edited.

## Desk sales

`POST /v1/admin/sales` records a walk-in sale paid by cash, transfer or POS: a verified purchase
plus a `desk_sales` row with the seller, amount received and change. With `checkIn: true` the
pass starts and today's visit is recorded in the same transaction. Transfer and POS references
pay for one order only.

## Receipt cleanup

`GET /v1/admin/storage/receipts/cleanup?olderThanDays=90` previews and
`POST /v1/admin/storage/receipts/cleanup` (Idempotency-Key) deletes the files of every receipt
version of orders whose passes all ended more than `olderThanDays` (at least 90) days ago. Pending,
not-started, running, rejected and cancelled orders are left alone. Rows and metadata stay;
`purgedAt` is set and download links answer NOT_FOUND. Runs are batched, audited and safe to repeat.

## Plan icons

Each ACTIVE plan has its own icon from `PLAN_ICONS` (`src/modules/catalog/icons.ts`, an enum in
OpenAPI). A clash returns VALIDATION_ERROR with `fieldErrors['body.icon']` naming the plan that has
it. Without an icon, a new plan takes the first free one for its kind. Restoring a plan whose icon
was taken gives it the next free one. Colour still follows the tier. Migration 0012 backfills
existing plans.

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
- Provision the first admin with `npm run db:seed` (BOOTSTRAP_ADMIN_EMAIL). Admins are never created through public signup.

## Verification on main

The tests target main's multi-item checkout and purchase-based check-in flow. They do not
assume the separate v1 branch's voucher, invitation, storage, or email implementation.

```bash
export TEST_DATABASE_URL=postgres://megatron:megatron@localhost:5432/megatron_test
npm run check
npm run test:tz
npm run test:e2e
```

Use a disposable database whose name contains a `test` segment. Tests reset that database;
`DATABASE_URL` and `.env` are never used as the test reset target. The E2E command needs
local Postgres and a database role with `CREATEDB`; it creates a fresh database, migrates it,
serves the compiled app in a child process, verifies customer/admin HTTP workflows, and
drops the database afterward. Set `E2E_REPORT` to choose the JSON report path (default:
`/tmp/megatron-main-e2e.json`).

All 18 former scaffold operations now have handlers. Receipt uploads persist in a private
S3-compatible bucket, with authorized, short-lived download links. The E2E runner starts local
storage and mail acceptance fixtures and verifies the full flow, including downloaded bytes.
See the [completed verification report](docs/verification/2026-10-16/completed/main.md) for
results and the boundary between local fixtures and live provider verification.

## Receipt storage and queued mail

Apply migration `0006_complete-main-workflows.sql` with `npm run db:migrate` before starting
this version. Configure the private bucket with the `S3_*` settings in `.env.example`.
Keep public access blocked and grant the service identity only object read/write/delete access
to `receipts/*`. Use HTTPS for deployed storage endpoints. Multipart files are limited to
4 MiB so the full request fits the hosting body limit. JPEG, PNG and PDF signatures are checked;
missing storage configuration or a failed PUT fails the purchase rather than accepting metadata
without a file. Existing receipts previously created without stored bytes need to be uploaded again.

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

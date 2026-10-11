# megatrons-api

Plan purchase, voucher and check-in API: Express 5, TypeScript, Drizzle ORM, Postgres (Supabase), deployed to Vercel.

- Build plan and scope: [docs/v1-plan.md](docs/v1-plan.md)
- Frontend-facing contracts and handoff status: [docs/api-integration.md](docs/api-integration.md)
- API docs: `http://localhost:4000/docs` (Scalar), raw spec at `/openapi.json` and in [openapi.json](openapi.json)
- The checked-in OpenAPI document is regenerated from the current route definitions and passes `npm run openapi:check`; use it for frontend client generation.
- Business settings (hours, bank accounts, policies): [megatron.config.ts](megatron.config.ts)
- Google sign-in, CSRF and admin setup: [docs/authentication.md](docs/authentication.md)
- Catalog filters, plan editing and type perks: [docs/catalog.md](docs/catalog.md)
- Purchases, multipart receipts, private storage and payment review: [docs/purchases.md](docs/purchases.md)
- Check-in, access deadlines, attendance days and termination: [docs/check-in.md](docs/check-in.md)
- Admin lists, customer management and Google invitation claims: [docs/admin-operations.md](docs/admin-operations.md)
- Admin SSE connection, event payloads, resume and refetch targets: [docs/live-updates.md](docs/live-updates.md)
- Transactional emails, retries, receipt journals and cron: [docs/jobs.md](docs/jobs.md)

## Local setup

Full step-by-step guide with troubleshooting: **[docs/SETUP.md](docs/SETUP.md)**.

Short version (needs Node 22.14+ and Postgres 16+ with a `megatron`/`megatron` user, or `docker compose up -d postgres`):

Docker exposes Postgres on **5433**. After copying `.env.example`, set both
`DATABASE_URL` and `DATABASE_DIRECT_URL` to
`postgres://megatron:megatron@localhost:5433/megatron` before migrating.

```bash
npm install
cp .env.example .env          # then fill in secrets
npm run db:migrate
npm run db:seed:sample        # bootstrap admin (BOOTSTRAP_ADMIN_EMAIL) + sample plans
npm run dev                   # http://localhost:4000/docs
```

`npm run db:seed` provisions the four plan types with empty perks alongside admin setup. Both seed modes preserve existing type settings; sample perks are only inserted for types that do not exist yet.

Tests use a separate database (`TEST_DATABASE_URL`, default `postgres://megatron:megatron@localhost:5432/megatron_test`), which is reset from migrations on every run:

For Docker, export `TEST_DATABASE_URL=postgres://megatron:megatron@localhost:5433/megatron_test`
in your shell first.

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
- `vercel.json` schedules `GET /v1/internal/cron/run` every 15 minutes; Vercel sends `Authorization: Bearer $CRON_SECRET`. Verify the hosting plan supports that frequency, or use an authenticated external scheduler. See [jobs and provider requirements](docs/jobs.md).
- Run `npm run db:migrate` against production before deploying schema-dependent code.
- Let the intended admin sign in with Google, then promote that account with `npm run db:seed` (`BOOTSTRAP_ADMIN_EMAIL`). Existing unlinked admins require an explicit verified `BOOTSTRAP_ADMIN_GOOGLE_SUB`; see the authentication guide. Admin roles are never granted through public signup.

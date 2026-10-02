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

# Local setup

Takes about 10 minutes the first time. When you're done you'll have the API running at
http://localhost:4000/docs.

## 1. Prerequisites

| Tool     | Version | Check           |
| -------- | ------- | --------------- |
| Node.js  | 22.14+  | `node -v`       |
| npm      | 10+     | `npm -v`        |
| Postgres | 16+     | see step 3      |
| Git      | any     | `git --version` |

Node **22.14 or newer** is required by the locked dependencies. The npm scripts also use
`--env-file-if-exists`, which Node versions before 22.9 reject with
`bad option: --env-file-if-exists`. With nvm: `nvm install 22 && nvm use 22`.

For Postgres, pick **one** of these:

- **Docker** (easiest): install Docker Desktop and make sure it's running.
- **Postgres installed on your machine** (Homebrew, Postgres.app, apt, the Windows installer).

## 2. Clone and install

```bash
git clone https://github.com/megatronsworkstation/megatrons-api.git
cd megatrons-api
npm install
cp .env.example .env
```

> **Windows:** keep the project out of OneDrive (e.g. `C:\dev\megatrons-api`, not
> `Desktop`/`Documents`, which OneDrive syncs). OneDrive locks files in `node_modules` while
> syncing, which causes `EPERM` errors and very slow installs.

You can leave `.env` as it is for local development. The example values point at a local
Postgres with user `megatron`, password `megatron`, and database `megatron`. Steps 3A and 3B
set that up.

## 3. Start Postgres

### 3A. Using Docker

```bash
docker compose up -d postgres
docker compose ps        # wait until postgres shows "healthy"
```

This creates the `megatron` user and both databases (`megatron` and `megatron_test`).

Docker exposes Postgres on port **5433**, so a local Postgres can keep using port 5432.
When using Docker, change both `DATABASE_URL` and `DATABASE_DIRECT_URL` in `.env` to
`postgres://megatron:megatron@localhost:5433/megatron`. For tests, set
`TEST_DATABASE_URL=postgres://megatron:megatron@localhost:5433/megatron_test` in your shell.

### 3B. Using Postgres installed on your machine

The app expects a `megatron` user that does not exist on a fresh install, so create it.
Connect as your admin user (on macOS/Homebrew that's your own username; on Linux use
`sudo -u postgres psql`; on Windows use the `postgres` user you set up during install):

```bash
psql -d postgres
```

Then run:

```sql
CREATE ROLE megatron WITH LOGIN PASSWORD 'megatron' CREATEDB;
CREATE DATABASE megatron OWNER megatron;
CREATE DATABASE megatron_test OWNER megatron;
\q
```

Check it works:

```bash
psql postgres://megatron:megatron@localhost:5432/megatron -c "select 1"
```

## 4. Create the tables and sample data

```bash
npm run db:migrate
npm run db:seed:sample
```

You should see `migrations applied successfully!` and then `Sample types and plans ready.`

For an admin account, first sign in with Google, then set `BOOTSTRAP_ADMIN_EMAIL` (and
optionally `BOOTSTRAP_ADMIN_NAME`) in `.env` and re-run the seed. Existing unlinked admins
require an explicitly verified Google subject; see [authentication](authentication.md).
Seeding is safe to run more than once.

## 5. Run the API

```bash
npm run dev
```

Open http://localhost:4000/docs. You should see the Scalar API reference.

Check `http://localhost:4000/v1/health`: it should return `{"ok":true,"db":"up"}`.
`http://localhost:4000/v1/plans` should return the seeded plans with prices and perks.
The v1 branch implements the catalog and purchase handlers.

To keep an existing `.env` unchanged, put separate local settings in `.env.local` and run
`npm run dev:local`. For that file, migrations and sample seeding can be run with:

```bash
node --env-file=.env.local node_modules/drizzle-kit/bin.cjs migrate
npx tsx --env-file=.env.local src/db/seed.ts --sample
```

## 6. (Optional) Run the tests

```bash
npm test
```

Tests use the `megatron_test` database and wipe it on every run. Never point
`TEST_DATABASE_URL` at a database you care about.

`npm run check` runs the same checks as CI (typecheck, lint, OpenAPI drift, tests).
`npm run test:tz` uses Unix `TZ=` syntax. On Windows, npm runs scripts with `cmd.exe` even
when you start them from Git Bash, so it fails there. Run it from WSL, or skip it locally (CI runs it).

## Optional services

None of these are needed to start the API:

- **File storage (MinIO):** required for receipt uploads. Run
  `docker compose --profile storage up -d minio` and configure the `receipts` bucket, or
  configure another S3-compatible provider. See [purchases](purchases.md).
- **Email (Plunk), Google sign-in, cron:** credentials can stay empty for server startup.
  Configure them to exercise the corresponding provider workflows.

## Troubleshooting

| Error                                                                                        | Cause                                                                              | Fix                                                                                                                             |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `bad option: --env-file-if-exists`                                                           | Node is older than 22.9                                                            | Upgrade to Node 22.14+ (step 1)                                                                                                  |
| `Invalid environment variables: DATABASE_URL: ...expected string, received undefined`        | No `.env` file                                                                     | `cp .env.example .env`                                                                                                          |
| `connect ECONNREFUSED 127.0.0.1:5432`                                                        | Postgres isn't running, or the URL uses the wrong port                              | Start your local Postgres, or use Docker and set the database URLs to port 5433 (step 3A)                                       |
| `role "megatron" does not exist`                                                             | Local Postgres without the app user                                                | Run the SQL in step 3B                                                                                                          |
| `password authentication failed for user "megatron"`                                         | The URL points at the wrong Postgres instance, or has a different password          | Check the port (Docker uses 5433) and password in `.env`                                                                         |
| `database "megatron" does not exist`                                                         | User exists but the database doesn't                                               | `CREATE DATABASE megatron OWNER megatron;`                                                                                      |
| `database "megatron_test" does not exist` (when running tests)                               | Docker volume created before the test DB was added, or 3B step skipped             | `docker compose exec postgres createdb -U megatron megatron_test`, or the SQL in 3B                                             |
| `pull access denied for minio/minio, repository does not exist` (and `postgres Interrupted`) | An older Compose file references a different storage image                         | Use the current Compose file and run `docker compose up -d postgres`; enable the storage profile when needed                     |
| `EADDRINUSE: address already in use :::4000`                                                 | Something else is on port 4000                                                     | Stop it, or set `PORT=4001` in `.env`                                                                                           |
| `HASH_SECRET: ...` or `VOUCHER_ENCRYPTION_KEY: must be 32 bytes`                             | A secret in `.env` was edited to an invalid value                                  | Restore it from `.env.example`, or generate one: `openssl rand -base64 48` / `openssl rand -base64 32`                          |

Starting over with Docker (this deletes all local data):

```bash
docker compose down -v
docker compose up -d postgres
npm run db:migrate && npm run db:seed:sample
```

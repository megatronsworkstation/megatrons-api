Customer and admin workflow verification — 11 October 2026

All **116 local role-workflow checks passed** against the v1 backend at commit
c485e0b, using real HTTP requests, PostgreSQL 18.6 and filesystem-backed
S3 test storage. The run used Node 26.8.2 on macOS ARM64. The earlier 193-test
regression run, both timezone runs, typecheck, lint, OpenAPI validation and build
are recorded in [the API handoff](../../api-integration.md#handoff-and-release-status).

| Area | Verified behavior |
| --- | --- |
| Customer profile | Profile completion, phone clearing, input validation, role retained as USER |
| Authorization | Anonymous denial, customer/admin separation, owner-only purchases and receipt links, CSRF and Origin checks |
| Catalog | Admin creation/editing, duplicate titles, public visibility, frozen purchase prices |
| Purchase | Concurrent same-key retries create one purchase; changed input is rejected |
| Receipt | Unavailable storage rolls back safely; retry, actual byte upload/download, replacement and one voucher |
| Review | Stale receipt, incorrect amount and reused bank transfer rejected; duplicate files retained as review evidence |
| Access | Hourly, single-day and attendance-day activation, one active session, same-day attendance deduplication |
| Ending access | Termination clears active access while retaining payment, voucher and attendance history |
| Admin lifecycle | Protected admin identities, suspension revokes logins, reactivation requires a fresh session, role mutation rejected |
| Notifications | Voucher resend and invitation retries queue once; 12 jobs remain pending with email delivery deferred |
| SSE | Committed events arrive without voucher secrets; Last-Event-ID reconnection receives subsequent changes |
| Logout | Customer and admin sessions stop authorizing requests after logout |

The latest run recorded **21 admin audit actions** and 11 distinct SSE event types.
[The JSON trace](role-e2e.json) contains each expected HTTP result and its request ID.
[The command output](role-e2e-output.txt) records the executed checks.
[The validation manifest](manifest.json) checks their agreement and hashes the saved artifacts.

The authenticated journeys start from temporary database fixture sessions. Real Google
sign-in could not start: the running app returned 503 AUTH_PROVIDER_UNAVAILABLE
because its Google client credentials are absent. Invitation claiming through Google
and inbox delivery therefore remain unverified.

Receipt bytes traveled through the application's S3 adapter and a
[S3rver 3.7.1 fixture](https://github.com/jamhall/s3rver). Its installed authentication
middleware parses SigV4 without validating the signature. These results verify
transport, ownership handling and bytes; compatibility and access policy for a
configured production storage provider still need a real provider test.

The runner tests a closed-day date override first and rejects activation with
409 OUTSIDE_OPENING_HOURS, then uses an open-day override for successful activation.
Both overrides apply only inside the isolated test process, so the test can run
on any weekday and replaces any existing override for its test date. That process used a fresh database named
megatron_role_e2e_<eight hex characters>. The application's schedule and
the local development database were preserved. Example bank details and staff-supplied
test payment references were used; no real transfer was made.

The runner is [scripts/e2e-roles.mjs](../../../scripts/e2e-roles.mjs), with
[scripts/e2e-storage.cjs](../../../scripts/e2e-storage.cjs). It refuses an
application database whose name does not match the dedicated test pattern and refuses
a configured Plunk key. Its storage fixture binds only to loopback.

To rerun, provision and migrate a fresh disposable database, seed sample plans, and
supply an isolated environment file containing its database URL, an unused API port,
an unused loopback S3 endpoint, bucket and fixture credentials. Leave Google and Plunk
credentials empty. Install the storage dependency in a temporary directory and run:

~~~bash
npm run build
npm install --prefix "$ROLE_E2E_DEPS" --no-audit --no-fund s3rver@3.7.1
NODE_PATH="$ROLE_E2E_DEPS/node_modules" \
E2E_STORAGE_DIRECTORY="$ROLE_E2E_DEPS/objects" \
E2E_STORAGE_SCRIPT="$PWD/scripts/e2e-storage.cjs" \
node --env-file="$ROLE_E2E_ENV" scripts/e2e-roles.mjs
~~~

The runner starts storage after verifying the unavailable-storage case and stops its
HTTP and storage processes at the end. The caller must remove its disposable database
and temporary environment file after collecting the report.

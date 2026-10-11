# Frontend API handoff

This repository delivers the backend API and the contracts below. Frontend implementation belongs to the consuming team's application.

## Contract map

| Area | Guide |
| --- | --- |
| Google-only sign-in, profile completion, cookies, CSRF and account linking | [Authentication](authentication.md) |
| Public/admin plans, filters and shared type perks | [Catalog](catalog.md) |
| Purchase creation, multipart receipts, private URLs and bank review | [Purchases](purchases.md) |
| Activation, shortened access, attendance days, deadlines and termination | [Check-in and sessions](check-in.md) |
| Admin lists, customer lifecycle and invitation claim contract | [Admin operations](admin-operations.md) |
| Named events, payloads, refetch targets, resume and revoked admin access | [Admin SSE live updates](live-updates.md) |
| Queued email versus provider acceptance, retries and maintenance | [Jobs](jobs.md) |

All business routes use the `/v1` prefix. Authentication uses HTTP-only cookies; send credentials on authenticated requests. Cookie-authenticated writes require an allowed Origin and the session-bound CSRF header described in the authentication guide. An invitation claim starts while signed out and requires an allowed Origin. Routes marked idempotent also require a stable `Idempotency-Key` for one logical write; use a new key for a different action and reuse the original for transport retries.

Treat timestamps as UTC ISO 8601 and business dates as Africa/Lagos dates. Money is integer NGN kobo. List responses are `{ items, nextCursor }`; preserve filters/order while following a cursor, and reload the first page after changes that affect membership or ordering. Read current state after a historical idempotent replay.

API errors use `{ code, message, fieldErrors?, details?, requestId }`. Use `code` for flow decisions, `fieldErrors` for field feedback and `requestId` for support. The `x-request-id` response header is exposed to browser clients. SSE connection errors need a separate authenticated read because native EventSource does not expose the error JSON.

## Live updates

There is one SSE endpoint: **`GET /v1/admin/events`**, for ACTIVE ADMIN accounts. Use the [SSE guide](live-updates.md) for all 19 business event types and the separate `auth-revoked` control event. Customer screens use their read endpoints. Refresh current records on connection/reconnection; retained events supplement reads rather than providing a dashboard snapshot.

Invitation and voucher-resend events confirm that a job was queued. They do not confirm inbox delivery. The invitation token fragment, verified Google ownership and returned authorization URL are documented in the admin guide so the frontend team can implement its claim page without changing the backend sign-in model.

## Handoff and release status

The guides and route declarations describe the prepared implementation. The checked-in `openapi.json` is regenerated from the current route definitions with `npm run openapi:export` and passes `npm run openapi:check`. It includes all 56 operations and is ready for frontend client generation. The live `/openapi.json` and `/docs` use the same route declarations when the app runs. This contract check does not verify runtime endpoint behavior.

Local verification on 11 October 2026 used Node 22.14.0, npm 10.9.9 and PostgreSQL 18.6 on macOS ARM64, against commit `c485e0b` with the local Node requirement corrected to 22.14+. `npm run check` passed typecheck, lint, OpenAPI drift validation and all 193 tests across 18 files. Both timezone runs passed their eight tests, and `npm run build` passed. All migrations applied to fresh disposable databases; repeating migration and sample seeding preserved 13 plans and four plan types.

The development server and the compiled server with `NODE_ENV=production` each passed 21 live HTTP checks: health, docs, OpenAPI, public catalog reads, admin creation/editing/archive/restore, authorization and CSRF rejection, purchase creation and idempotent replay, and preservation of purchase prices after plan edits. Authentication for these local HTTP checks used fixture sessions. The suite's Google, storage and email checks use test doubles; these results do not verify live provider integrations or a deployment. Docker containers were not run because the local Docker daemon was unavailable.

Before marking a release verified, apply the migrations to the target database and provide the frontend team with the current spec and deployment URL. Verify Google sign-in through the browser, private receipt storage, email delivery and scheduled maintenance against that deployment. Confirm its app/API origins, Google redirect URI, receipt limits and scheduler.

The [customer/admin role workflow run](verification/2026-10-11/roles.md) passed 116 additional local checks over HTTP, covering all three plan kinds, receipt byte round-trips, review, activation, termination, account lifecycle and SSE reconnection. It uses fixture sessions and local S3 storage; Google sign-in, production storage compatibility and inbox delivery remain unverified.

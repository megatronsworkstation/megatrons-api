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

The guides and route declarations describe the prepared implementation. The SSE entry in the checked-in `openapi.json` has been updated from source inspection. The rest of that generated snapshot predates the latest implementation and must be fully regenerated before frontend client generation. Do not treat the current snapshot as the complete current contract. The live `/openapi.json` and `/docs` are built from route declarations when the app runs.

Before marking a release verified, execute the deferred backend checks, apply migrations `0005`–`0007`, regenerate OpenAPI and provide the frontend team with the resulting spec and deployment URL. Confirm the app/API origins, Google redirect URI, receipt limits and scheduler against that deployment. `npm run typecheck` passed locally using Node 26.8.2 after fixing the test helper and optional response-header types. No app, build, lint, tests, migrations, provider integrations or deployment has been run for this implementation. Those verification steps remain deferred under the current instruction not to run the app locally.

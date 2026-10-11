# Check-in and session contract

The handlers and regression coverage described here are prepared in source. `npm run typecheck` passes locally. Local app execution, tests and migrations passed; see [verification](api-integration.md#handoff-and-release-status). The committed OpenAPI document is regenerated and passes `npm run openapi:check`. Activation and cancellation queue notifications; delivery belongs to the jobs milestone.

## First arrival

1. Admins call `GET /v1/admin/check-in/:voucherIdOrCode`. The response includes the customer, frozen purchase terms, latest receipt with duplicate-file evidence, saved bank review, proposed access, receiving accounts and eligibility blockers. The preview is read-only; `canActivate` describes the current snapshot. A pending purchase still needs an actual bank check.
2. Admins call `POST /v1/admin/check-in/confirm` with session/CSRF headers, an `Idempotency-Key` and explicit bank evidence:

```json
{
  "voucherId": "<uuid>",
  "reviewedReceiptId": "<latest receipt uuid>",
  "verifiedPaymentReference": "BANK-TRANSFER-REFERENCE",
  "paymentDestinationId": "primary",
  "receivedAmountKobo": 100000,
  "acknowledgedShortenedMinutes": 90
}
```

The acknowledgement is required only for shortened hourly access and must equal the current `proposedAccess.grantedMinutes`. A missing or changed acknowledgement returns `422 VALIDATION_ERROR` with the current proposal in `details.proposedAccess`. Whole minutes are rounded down: a final sub-minute interval requires acknowledgement of zero, while `remainingSeconds` shows the actual available seconds. At exactly closing, check-in fails.

The transaction checks the customer account, unused voucher, latest receipt, saved amount, receiving account, normalized bank reference, remaining active session and opening hours. It commits payment verification, voucher redemption, the session, first attendance, audit entries, admin events and the activation notification job together. Closing and acknowledgement are checked again after bank-reference validation, which may wait on a competing transaction. An error rolls the transaction back and leaves the request key retryable.

For a purchase already verified through `/admin/purchases/:id/verify`, confirmation must match the saved bank review; it preserves the original reviewer and date. A completed review remains valid if its receiving account later leaves configuration. The preview includes `purchase.review` so the frontend can retain the approved values.

Repeating the same key returns its historical response. A new key for an already activated voucher returns `alreadyActivated: true`, the existing session and its first attendance. This does not record another arrival. Use the existing-session endpoint for later visits.

## Access and attendance

Business dates and schedules use Africa/Lagos throughout. The default schedule is Mon–Sat 09:00–20:00 WAT; Sunday is closed. Date overrides take priority. Opening is inclusive and closing is exclusive.

| Saved plan | Initial deadline | Returning visits |
| --- | --- | --- |
| Hourly | Earlier of purchased duration and that date's closing | No rollover; access ends at the saved deadline |
| Single day | Activation date's closing | No rollover |
| Attendance days | No overall deadline until the final attendance date starts | Each newly visited WAT date consumes one day; absent dates consume none |

`POST /v1/admin/sessions/:id/check-in` requires a new `Idempotency-Key` for each logical visit. A repeat arrival on the same WAT date returns `created: false` with the existing record and does not increment the balance. Concurrent arrivals serialize into one date record. Starting the final attendance day sets the session deadline to that date's closing; access remains valid until the deadline even though `daysRemaining` is zero.

An unfinished attendance-day plan reserves the customer's active-session slot between visits. Staff can end it through `POST /v1/admin/sessions/:id/terminate` with `{ "reason": "..." }` and an idempotency key. Termination preserves the payment, redeemed voucher and attendance history, records the actor/reason and ends access immediately. It is available for suspended customers. Repeated termination preserves the original action.

Check-ins save the closing time and permitted access deadline used for that visit. Later schedule changes do not rewrite or extend the saved record. Returning check-ins also require the current schedule to be open. Hourly and single-day terms cannot continue onto another business date. Unsupported consecutive-day snapshots fail with `INVALID_STATE`.

## Reads and cancellation

`GET /v1/me/sessions/active` returns `serverNow`, the current session, today's attendance and unused-voucher count. A session past its deadline is omitted even if maintenance has not updated its stored status. An attendance-day customer who is absent today retains the active plan with `attendingToday: false`, a null current-access deadline and no current countdown.

`GET /v1/me/sessions` returns `{ items, nextCursor }` scoped to the authenticated customer. It accepts inclusive WAT `startedFrom`/`startedTo`, `order`, `limit`, `cursor`, and optional EXPIRED/TERMINATED status. The EXPIRED filter includes stale ACTIVE rows past their saved deadline. Cursors preserve exact database timestamps and remain bound to account, filters and ordering. The UI uses `effectiveStatus` for access decisions and `status` for the stored lifecycle value.

`GET /v1/admin/sessions/:id` returns frozen terms, payment review, voucher summary, attendance dates and termination actor. `GET /v1/admin/vouchers/:idOrCode` returns summary/history without exposing the full code.

`POST /v1/admin/vouchers/:id/revoke` requires an idempotency key and reason. It revokes an unused voucher, cancels its pending or verified purchase, records an audit event and queues a notification. Bank evidence and transfer-reference uniqueness remain reserved after cancellation. A redeemed voucher returns `VOUCHER_REDEEMED`; end the session to stop access. Activation and cancellation take the same locks, preventing contradictory voucher/session states.

The compatibility route `POST /v1/admin/vouchers/:code/check-in` retains its `{ sessionId, daysUsed, status }` response and now shares the canonical activation/attendance rules. It requires complete saved bank verification before first use, and accepts `{ "acknowledgedShortenedMinutes": 90 }` for late hourly activation. Once redeemed, it records today's attendance on the existing session. It cannot bypass opening hours, customer suspension, balance or deadline checks.

## Transaction and verification details

Business writes lock the customer, purchase, voucher and session in that order. Customer rows use `FOR NO KEY UPDATE` because their IDs remain stable; this serializes business updates while allowing foreign-key key-share locks to coexist, following the [PostgreSQL lock compatibility rules](https://www.postgresql.org/docs/16/explicit-locking.html#LOCKING-ROWS). Activation expires stale ACTIVE sessions in the same transaction before inserting a replacement, preserving the one-active-session database constraint.

Regression coverage is authored in `tests/sessions.test.ts` for replay, competing vouchers, transfer reuse, rollback, closing reached during verification, acknowledgement changes, foreign-key lock compatibility, same-date concurrent attendance, absences, final-day expiry, retained closing times, revocation races, termination, historical receiving accounts and owner-scoped pagination. This coverage passed within the 193-test regression suite. The [role workflow report](verification/2026-10-11/roles.md) also exercises hourly, single-day and attendance-day activation through HTTP, with an isolated open-day override. Admin operations and local cron were exercised; live notification delivery remains unverified.

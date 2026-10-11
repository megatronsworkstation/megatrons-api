# Admin live updates (SSE)

`GET /v1/admin/events` is the API's single live-update endpoint. It streams changes across the admin dashboard. Customer screens use their normal read endpoints; there is no customer SSE endpoint in this version.

## Connection and authentication

Open the stream after `GET /v1/me` confirms an ACTIVE account with `role: "ADMIN"`:

```js
const events = new EventSource(`${apiUrl}/v1/admin/events`, {
  withCredentials: true,
});
```

Authentication uses the same HTTP-only session cookie as other API requests. This GET requires no CSRF token, idempotency key or request body. Keep credentials out of the URL. The frontend origin must be in `WEB_ORIGINS`. The current SameSite=Lax cookies require a same-site app/API deployment or reverse proxy; see [authentication](authentication.md).

Before opening the stream, failures return the normal JSON error body:

| HTTP status | Code | Frontend action |
| --- | --- | --- |
| 401 | `UNAUTHENTICATED` | Stop the subscription and require sign-in. |
| 403 | `ACCOUNT_INACTIVE` | Stop the subscription and show the account status. |
| 403 | `FORBIDDEN` | Stop the subscription; the account lacks admin access. |

A successful response is `200 text/event-stream; charset=utf-8`, with `Cache-Control: no-cache, no-transform` and `X-Accel-Buffering: no`. Proxies must pass through the stream without buffering.

## Wire format

The connection begins with:

```text
retry: 3000
: connected

```

A business event looks like this; the blank line terminates the frame:

```text
id: 812-41
event: CHECK_IN_RECORDED
data: {"type":"CHECK_IN_RECORDED","at":"2026-10-09T09:15:00.000Z","usageSessionId":"0199a3b2-5c1e-7d2a-9f10-3b4c5d6e7f80","checkInId":"0199a3b2-5c1e-7d2a-9f10-3b4c5d6e7f81","userId":"0199a3b2-5c1e-7d2a-9f10-3b4c5d6e7f82","businessDate":"2026-10-09"}

```

| Field | Meaning |
| --- | --- |
| SSE `id` / browser `event.lastEventId` | Opaque resume position. Preserve the exact string; do not calculate, increment or sort it. |
| SSE `event` | Named event type from the catalog below. Use `addEventListener(type, handler)`. An `onmessage` handler alone will not receive these named events. |
| JSON `type` | Same name as the SSE event. |
| JSON `at` | UTC ISO 8601 timestamp when the event row was recorded, not a client receipt time or access deadline. |
| Other JSON fields | Record IDs and small display fields listed below. Fields are at the top level, rather than nested under `payload`. |

The server writes `: ping` comments after roughly 15 seconds without a business event. Comments have no event ID or JSON body. Ignore additional JSON fields for forward compatibility. Events contain neither voucher codes, invitation tokens nor receipt URLs; fetch the authorized record when needed.

## Event catalog and refetch targets

Use each event to invalidate the affected records and lists. The event is a change signal, not a complete record or a command to repeat a write.

| Event | Current fields beyond `type` and `at` | Records/lists to refresh |
| --- | --- | --- |
| `PLAN_CREATED` | `planId`, `title`, `status` | Plans and that plan's detail. |
| `PLAN_UPDATED` | `planId`, `title`, `status` | Plans and that plan's detail. |
| `PLAN_ARCHIVED` | `planId`, `title`, `status` | Plans and that plan's detail. |
| `PLAN_RESTORED` | `planId`, `title`, `status` | Plans and that plan's detail. |
| `PLAN_TYPE_UPDATED` | `planTypeId`, `name` | Types and plans displaying the type's shared perks. |
| `PURCHASE_SUBMITTED` | `purchaseId`, `receiptId`, `receiptVersion`, `userId` | Purchases, purchase detail, vouchers and customer purchase summaries. |
| `RECEIPT_REPLACED` | `purchaseId`, `receiptId`, `receiptVersion`, `userId` | Purchases and purchase detail, including receipt review/duplicate evidence. |
| `PURCHASE_VERIFIED` | `purchaseId`, `userId` | Purchases and purchase detail. |
| `PURCHASE_REJECTED` | `purchaseId`, `userId`, `voucherId` | Purchases, purchase detail, vouchers and voucher detail. |
| `VOUCHER_REVOKED` | `purchaseId`, `voucherId`; `userId` when explicitly revoked by staff | Vouchers, voucher detail and the related purchase. |
| `VOUCHER_RESENT` | `voucherId`, `purchaseId`, `userId` | Voucher detail/history. This records queuing a resend, not inbox delivery. |
| `USER_CREATED` | `userId` | Customers and customer detail. |
| `USER_UPDATED` | `userId`; `invitationId` and `googleLinked: true` when an invitation is claimed | Customers and customer detail. |
| `CUSTOMER_INVITED` | `userId`, `invitationId` | Customer detail/invitation status. This records queuing an invitation, not inbox delivery. |
| `SESSION_STARTED` | `usageSessionId`, `purchaseId`, `userId` | Active/past sessions, session detail, related purchase/voucher and customer summaries. |
| `CHECK_IN_RECORDED` | `usageSessionId`, `checkInId`, `userId`, `businessDate` | Attendance, active sessions and session detail. `businessDate` is a WAT date. |
| `SESSION_TERMINATED` | `usageSessionId`, `userId` | Active/past sessions, session detail and customer summaries. |
| `SESSION_EXPIRED` | `usageSessionId`, `userId` | Active/past sessions, session detail and customer summaries. |
| `USER_STATUS_CHANGED` | `userId`, `status` | Customers, customer detail and screens offering actions for that account. |

Refetch through these existing endpoints, using the IDs above:

| Resource | Admin GET endpoints |
| --- | --- |
| Plans/types | `/v1/admin/plans`, `/v1/admin/plans/:id`, `/v1/admin/types` |
| Purchases | `/v1/admin/purchases`, `/v1/admin/purchases/:id` |
| Vouchers | `/v1/admin/vouchers`, `/v1/admin/vouchers/:idOrCode` |
| Customers | `/v1/admin/users`, `/v1/admin/users/:id` |
| Sessions | `/v1/admin/sessions/active`, `/v1/admin/sessions`, `/v1/admin/sessions/:id` |
| Attendance | `/v1/admin/check-ins/today` |

All active admins receive the same event feed. The stream has no user, date, status or other subscription filters. Filter the subsequent reads as the screen requires. When an event changes ordering or membership, reload the list from its first page with the existing filters instead of appending to an old cursor chain. Coalesce related invalidations: activation produces `PURCHASE_VERIFIED` when required, `SESSION_STARTED` and `CHECK_IN_RECORDED` in one transaction.

## Initial load, reconnect and retention

Connect first and refetch current dashboard records on every `open` event. Register business-event listeners immediately after creating the EventSource. If an event arrives during a record fetch, schedule another refresh so an older response cannot overwrite the latest state.

Without a valid `Last-Event-ID`, the server starts at the current database visibility boundary. It does not replay the retained history as an initial snapshot. Transactions already in progress at that boundary can appear once committed. Events are delivered in transaction-ID/row-ID order, after earlier in-flight transactions finish; rolled-back events never appear. Long transactions can delay delivery. Do not sort by `at` or assume a fixed delivery latency.

The stream polls roughly every two seconds and ends after about 270 seconds. The same native EventSource reconnects using the advertised three-second retry and sends its last received ID. Keep that instance during transient errors instead of creating another connection on every error. On logout or leaving the admin area, call `events.close()`.

Native EventSource starts with an empty resume ID when recreated, including after a page reload. It has no option to supply custom request headers. The API reads `Last-Event-ID` only; it has no resume query parameter. Non-browser or same-origin custom stream clients can send the header, but cross-origin custom-fetch clients would also need that header added to the API's CORS allowlist. Native automatic reconnects use the browser's built-in behavior. These browser semantics follow the [HTML EventSource standard](https://html.spec.whatwg.org/multipage/server-sent-events.html#the-eventsource-interface); custom-header preflights follow the [Fetch CORS standard](https://fetch.spec.whatwg.org/#cors-safelisted-request-header).

Retained events resume strictly after the supplied ID. Retention defaults to **seven days**, configured by `jobs.adminEventRetentionDays`, and deletion runs through [maintenance](jobs.md). There is no retention-gap/reset event: a cursor older than deleted history cannot recover those events. Refetch current records after any reconnect, page reload, long disconnect or WAT date change. Delivery is not an exactly-once client-side effect; make handlers safe to repeat. Some state changes, such as deadline passage before maintenance, are visible in read responses before an event is emitted. Use the API's saved deadlines/effective status and refresh on focus as needed.

## Revoked access and errors

The server rechecks the authenticated admin session about every 30 seconds. Revocation, expiry, loss of admin role or account inactivity produces this control event before closing:

```text
event: auth-revoked
data: {}

```

This control event has no new ID, `type` or `at`. Close the EventSource, clear admin data and check the current account/sign-in state. Do not blindly reopen it. The next authenticated read provides the appropriate 401/403 response if access is gone.

Native EventSource's `error` callback does not provide the failed HTTP status or API JSON error. Use a credentialed `GET /v1/me` to distinguish lost account access from a connection failure. If that read succeeds as an ACTIVE ADMIN, retain the connection while its state is `CONNECTING`; if it is `CLOSED`, create a new subscription after bounded backoff and refetch the dashboard. Avoid parallel reconnect loops. Show an offline/reconnecting state while cached data may be stale.

## Browser listener example

The callback functions in this documentation example belong to the consuming app. `invalidateAndRefetch` refreshes the catalog targets above; `refetchDashboard` refreshes the visible records. Keep one subscription for the mounted admin area.

```js
const eventTypes = [
  'PLAN_CREATED', 'PLAN_UPDATED', 'PLAN_ARCHIVED', 'PLAN_RESTORED',
  'PLAN_TYPE_UPDATED', 'PURCHASE_SUBMITTED', 'RECEIPT_REPLACED',
  'PURCHASE_VERIFIED', 'PURCHASE_REJECTED', 'VOUCHER_REVOKED',
  'VOUCHER_RESENT', 'USER_CREATED', 'USER_UPDATED', 'CUSTOMER_INVITED',
  'SESSION_STARTED', 'CHECK_IN_RECORDED', 'SESSION_TERMINATED',
  'SESSION_EXPIRED', 'USER_STATUS_CHANGED',
];

const events = new EventSource(`${apiUrl}/v1/admin/events`, {
  withCredentials: true,
});
for (const type of eventTypes) {
  events.addEventListener(type, (event) => {
    const change = JSON.parse(event.data);
    invalidateAndRefetch(change, event.lastEventId);
  });
}
events.addEventListener('open', refetchDashboard);
events.addEventListener('auth-revoked', () => {
  events.close();
  clearAdminDataAndCheckAccess();
});
events.addEventListener('error', () => {
  showConnectionState(events.readyState);
  checkCurrentAccountAccess();
});

// Call on logout or when the admin area is unmounted:
// events.close();
```

## Verification status

This contract was checked against the route, stream loop and every current event producer by source inspection. The full checked-in OpenAPI document has been regenerated from the routes, and `npm run openapi:check` passes. Local app execution, build, migrations and the regression suite passed. The [role workflow run](verification/2026-10-11/roles.md) connected to the SSE endpoint over HTTP and verified committed events and Last-Event-ID reconnection. Browser cookie behavior, deployed proxies and function-duration handling still require deployment verification.

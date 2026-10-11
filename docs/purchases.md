# Purchase, receipt and voucher contract

The current receipt transport is multipart, following Phase B on `main`. Google cookie sessions, allowed origins and signed CSRF tokens protect all writes; see [authentication.md](authentication.md).

## Customer workflow

1. `POST /v1/purchases` with `{ "planId": "<uuid>" }` and an `Idempotency-Key` creates an AWAITING_RECEIPT purchase. Prices, plan terms, type perks and bank details come from the server. The receiving account is the first active destination in `megatron.config.ts`. The saved snapshots remain stable after catalog or bank-config changes.
2. `POST /v1/purchases/:id/receipts` with the same authentication headers and a new `Idempotency-Key` sends exactly one multipart field named `file`. The server validates the bytes and MIME type, uploads the file to private storage and commits the receipt, unused voucher, notification job and admin event together. The purchase becomes PENDING_VERIFICATION. This action does not confirm payment.
3. Additional receipts use new keys, add immutable versions and retain the existing voucher code and first-submission time. The newest receipt is presented first. VERIFIED, REJECTED and CANCELLED purchases do not accept new receipts.
4. `GET /v1/me/purchases` and `GET /v1/me/purchases/:id` return saved terms, receipt metadata, voucher summary and current state. `GET /v1/me/vouchers` returns summaries; `GET /v1/me/vouchers/:idOrCode` accepts an ID or a loosely typed code. Full codes are shown only to their owner and omitted for revoked vouchers.
5. `GET /v1/me/purchases/:id/receipts/:receiptId/url` returns a short-lived signed download URL after checking both purchase ownership and receipt membership. It forces attachment disposition and the server-detected content type.

Same-key retries replay the saved response; changed input returns `409 IDEMPOTENCY_KEY_REUSED`. For receipts, input identity includes purchase, checksum, byte size, sanitized filename and detected content type. Replaying a submission does not upload another object, generate another code or queue another notification. The saved retry response contains encrypted voucher ciphertext; the full code is decrypted only for the authorized response. Refetch purchase detail when you need its current state after a replay.

Customer lists return `{ items, nextCursor }`. Purchase lists accept `status`, inclusive WAT `createdFrom`/`createdTo`, `order`, `limit` and `cursor`; voucher lists accept `status`, `order`, `limit` and `cursor`. Keep filters, order and account unchanged when following a cursor. Ordering uses exact database timestamps and IDs. Other customers' purchases, receipts and vouchers return 404.

## Receipt limits and storage

`GET /v1/info` advertises `receiptUploads.maxBytes`, `allowedTypes`, `field` and `transport`. The effective limit is `min(config.uploads.maxBytes, 4,000,000)` bytes, including the exact boundary, for JPEG, PNG and PDF files allowed by configuration. The lower multipart cap leaves room for request framing. Content mismatches or extra fields/files return 422; oversized files return 413. Missing storage configuration or failed storage operations return `503 STORAGE_UNAVAILABLE` without issuing a voucher.

Configure `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` and `S3_FORCE_PATH_STYLE`. Optional `S3_SESSION_TOKEN` supports temporary credentials. Use the provider's actual region, a private bucket and credentials restricted to receipt object PUT, GET and DELETE. Production requires HTTPS. The adapter signs the uploaded payload and each download URL using [AWS Signature Version 4](https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sig-v4-header-based-auth.html); [signed GET response overrides](https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html) control content type and disposition.

File storage and PostgreSQL do not share a transaction. If database work fails after upload, cleanup first checks whether a committed receipt references the object. Referenced objects are preserved. Unreferenced objects are deleted on a best-effort basis; failed reconciliation or deletion retains the object for future maintenance. An orphan reconciliation job remains part of the jobs milestone.

The current flow does not expose the older presigned PUT/upload-ID endpoints or use `receipt_uploads`. Its schemas and table are retained for compatibility. Receipt metadata responses omit storage keys, ciphertext and code hashes. Ordinary and error request logs redact voucher-code path parameters and OAuth query values.

## Admin payment review

`GET /v1/admin/purchases/:id` returns customer information, receipt versions, review details and matching-file evidence from other purchases. Matching checksums are evidence for staff; they do not establish whether a transfer occurred. Admin receipt URLs use `/v1/admin/purchases/:id/receipts/:receiptId/url` and the same forced download behavior.

`POST /v1/admin/purchases/:id/verify` now requires the actual bank-review fields alongside the reviewed receipt ID:

```json
{
  "reviewedReceiptId": "<latest receipt uuid>",
  "verifiedPaymentReference": "BANK-TRANSFER-REFERENCE",
  "verifiedPaymentDestinationId": "primary",
  "verifiedAmountKobo": 100000
}
```

The admin checks the incoming bank transfer before sending these values. The server requires the saved expected amount and a configured or historically saved receiving account. Incoming transfer references are normalized for case, Unicode compatibility forms and whitespace. The database prevents the same receiving-account/reference pair from approving two purchases, including concurrent attempts. Sending only `reviewedReceiptId` is no longer sufficient.

`POST /v1/admin/purchases/:id/reject` requires `{ "reviewedReceiptId": "<uuid>", "reason": "..." }`. It records the rejection, revokes the unused voucher and queues a customer notification. Both review actions require an `Idempotency-Key`, check that the reviewed receipt is still the latest, and lock the customer, purchase and voucher in the same order as receipt submission. They commit audit entries and admin events with the state change. A stale receipt returns `409 RECEIPT_CHANGED`; an incorrect amount returns `409 PAYMENT_AMOUNT_MISMATCH`; a reused transfer returns `409 PAYMENT_ALREADY_USED`.

Verification leaves the voucher unused. Activation and attendance use the shared transactions documented in [check-in.md](check-in.md). The [admin purchase list](admin-operations.md) is prepared in source. Notification jobs are queued with the business write. The delivery worker, templates and cron cleanup are prepared in [jobs](jobs.md); provider execution remains unverified.

## Verification status

Handlers and regression coverage are prepared in source. Tests cover concurrent creation/submission, replay, frozen snapshots, file limits, failed storage/database work, conservative cleanup after a committed write, private downloads, owner-scoped pagination, stale reviews, transfer reuse and rejection. Storage tests include the published AWS signing examples and mocked HTTP operations. `npm run typecheck` passes locally. Local app execution, build, lint, tests and migrations passed. The [role workflow report](verification/2026-10-11/roles.md) covers multipart bytes, receipt replacement, downloads, review and ownership through HTTP with local storage. Live storage compatibility and email delivery are unverified, and the committed OpenAPI document is regenerated and passes `npm run openapi:check`. Multipart submissions now retain a durable object reservation across failed transactions; see [jobs](jobs.md) for conservative cleanup and migration `0007`.

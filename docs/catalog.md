# Catalog contract

Plans use the current type model: `BASIC`, `VIP`, `CONFERENCE` and `ADDON`. Each type owns a comma-separated `perks` string, which is returned with every public and admin plan response. Icons and colors follow the selected type when creating a plan or changing its type. Other edits preserve existing presentation.

| Route | Behavior |
|---|---|
| `GET /v1/plans` | Public list of active plans |
| `GET /v1/admin/plans` | Admin list of active and archived plans |
| `GET /v1/admin/plans/:id` | Admin plan detail, including archived plans |
| `POST /v1/admin/plans` | Create an active plan |
| `PATCH /v1/admin/plans/:id` | Edit selected fields |
| `POST /v1/admin/plans/:id/archive` | Hide a plan from the public catalog |
| `POST /v1/admin/plans/:id/restore` | Restore a plan after validating its terms and title |
| `GET /v1/admin/types` | Complete set of configured plan types; `nextCursor` is null |
| `PATCH /v1/admin/types/:id` | Replace a type's perks with `{ "perks": "Solar Power, Water" }`; an empty string clears them |

All admin routes require an active ADMIN session. Writes also require an allowed `Origin`, the session-bound CSRF cookie and the matching `X-CSRF-Token` header described in [authentication.md](authentication.md).

## Listing plans

Both plan lists accept `limit`, `cursor`, `search`, `durationUnit`, `sort` and `order`. Search matches a literal, case-insensitive title substring; `%`, `_` and backslash are literal characters. `sort` accepts `priceKobo`, `title` or `createdAt`; `order` accepts `asc` or `desc`. The public default is price ascending; the admin default is creation time descending. Admins can also filter `status=ACTIVE` or `status=ARCHIVED`; omitting it includes both.

Responses use `{ "items": [...], "nextCursor": "..." }`. Follow the cursor with the same route, filters and ordering; `limit` can change. A malformed cursor or one from a different query returns `422 VALIDATION_ERROR`. Ordering includes the plan ID as a tie breaker and preserves timestamp microseconds. A null cursor marks the final page. Concurrent catalog edits can move records between pages; cursors do not freeze the catalog.

## Creating and editing plans

For example, create a multi-day plan with:

```json
{
  "title": "VIP Weekly",
  "type": "VIP",
  "priceKobo": 4000000,
  "durationValue": 5,
  "durationUnit": "DAYS",
  "dayCountingMode": "ATTENDANCE_DAYS"
}
```

Creation defaults an omitted `type` to BASIC. Prices are positive safe integers in kobo. Durations are positive integers, at most 24 for HOURS and 366 for DAYS. Multi-day plans require `ATTENDANCE_DAYS`; hourly plans require a null or omitted mode. A one-day plan can omit the mode. Titles are normalized for active-title uniqueness, including Unicode compatibility forms, case and repeated whitespace. A conflict returns `409 DUPLICATE_PLAN_TITLE`, including a competing restore.

PATCH preserves omitted fields, including type. The handler locks the current plan, merges the patch and applies creation rules to the complete result. Converting an attendance plan to hourly access therefore needs an explicit clear:

```json
{
  "durationValue": 4,
  "durationUnit": "HOURS",
  "dayCountingMode": null
}
```

Archive and restore return the full admin plan, including type perks. Repeating archive preserves the original archive timestamp; repeating restore has no additional effect. A failed restore leaves the plan archived. Missing plan or type IDs return `404 NOT_FOUND`.

Plan and type changes write audit entries and admin events in the same database transaction. SSE subscribers can refetch on `PLAN_CREATED`, `PLAN_UPDATED`, `PLAN_ARCHIVED`, `PLAN_RESTORED` or `PLAN_TYPE_UPDATED`. Plan edits and type-perk edits do not rewrite stored purchase snapshots.

## Setup and verification

The normal seed provisions all four types with empty perks. The sample seed inserts example perks for missing types and sample plans. Re-running either preserves existing type settings; use the admin type endpoint to change them.

Catalog handlers and regression tests are prepared in source. The new coverage includes concurrent writes, restore conflicts, rollback of plan/audit changes when an event write fails, merged duration rules, snapshot preservation, list filters and cursor boundaries. `npm run typecheck` passes locally. Local app execution, build, lint, tests and migrations passed. The [role workflow report](verification/2026-10-11/roles.md) includes catalog writes and all three plan kinds. The committed OpenAPI document is regenerated and passes `npm run openapi:check`.

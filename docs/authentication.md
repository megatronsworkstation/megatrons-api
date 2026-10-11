# Google authentication

Google is the only sign-in provider. Public sign-in creates a USER after verified Google ownership. Admins are provisioned through the restricted seed process. New accounts have no name until the customer completes their profile; phone is optional.

## Google client configuration

Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` for a web OAuth client. Register this exact redirect URI in Google Cloud:

```text
<API_URL>/v1/auth/oauth/google/callback
```

Set `API_URL` to the public API origin and put the frontend origin first in `WEB_ORIGINS`. The callback redirects to that frontend. Production URLs use HTTPS. With the current SameSite=Lax cookies, the web app and API must share a site, such as `app.example.com` and `api.example.com`, or use a same-site reverse proxy.

The implementation follows [Google's OpenID Connect protocol](https://developers.google.com/identity/openid-connect/openid-connect). The client secret stays server-side. Provider access and refresh tokens are neither exposed to the browser nor persisted.

## Browser flow

1. Fetch `GET /v1/auth/oauth/google/url?returnPath=/dashboard` with `credentials: 'include'`.
2. Navigate to the returned `url`.
3. Google returns to the callback. The API verifies the browser binding, consumes state once, exchanges the code with PKCE, and verifies the signed ID token.
4. The API issues the session and CSRF cookies and redirects to the allowlisted frontend path. Read the profile from `GET /v1/me`.

`returnPath` must exactly match an entry in `config.auth.allowedReturnPaths`. The callback returns errors through `/login?error=<code>`. Important codes are `AUTH_CHALLENGE_INVALID`, `ACCOUNT_INACTIVE`, `ACCOUNT_LINK_REQUIRED` and `AUTH_PROVIDER_UNAVAILABLE`.

The browser that starts the flow must finish it. A copied callback URL cannot sign another browser in. State is hashed in the database and consumed atomically before code exchange. A failed or cancelled flow requires a new authorization URL. OAuth starts use the shared database rate limit configured by `auth.rateLimits.perIpPerHour`.

## Authenticated writes

Fetch `GET /v1/auth/csrf` with credentials. It returns `{ token }` and sets the companion CSRF cookie. Send `X-CSRF-Token: <token>` on authenticated POST, PATCH, PUT and DELETE requests, with credentials. Browsers send the Origin header automatically; that origin must be in `WEB_ORIGINS`.

```js
const { token } = await fetch(`${apiUrl}/v1/auth/csrf`, {
  credentials: 'include',
}).then((response) => response.json());

await fetch(`${apiUrl}/v1/me`, {
  method: 'PATCH',
  credentials: 'include',
  headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
  body: JSON.stringify({ name: 'Ada' }),
});
```

Tokens are bound to the opaque session cookie. A forged cookie/header pair or a token copied from another session fails. Login rotates both cookies. `POST /v1/auth/logout` requires the token, revokes the current session, and clears both cookies. Existing sessions can obtain their token from `/auth/csrf`.

## Linking and existing accounts

An unknown Google subject whose email matches an existing user receives `ACCOUNT_LINK_REQUIRED`. Email matches do not merge accounts or grant roles.

An authenticated customer can start `GET /v1/auth/oauth/google/url?intent=LINK` using the same credentials and `X-CSRF-Token`. The callback adds the proven Google identity to the original user only if the initiating session is still valid and the account is active. A Google subject already linked to another user cannot be moved by this flow. Linking preserves the current session.

An active unlinked USER can receive a staff-issued invitation and claim that exact profile through verified Google sign-in; see [admin-operations.md](admin-operations.md). The token and a verified Google email matching the invitation are both required. A known Google subject is never moved from another user. Existing unlinked admins still require restricted identity provisioning.

## Bootstrap admin

For a new installation, let the intended admin sign in with Google first. Set `BOOTSTRAP_ADMIN_EMAIL` to that account's email, then run the restricted admin seed when execution is enabled. The seed promotes the existing Google-linked user and preserves its identity and account status.

For an existing unlinked admin, also set `BOOTSTRAP_ADMIN_GOOGLE_SUB` to a Google subject obtained from verified identity evidence. The seed associates that exact subject with the configured account. It refuses a subject already owned by another user. Rerunning the seed is safe. Neither public signup nor the callback reads the bootstrap email to assign an admin role.

## Current implementation state

Source changes, migrations `0005_oauth_browser_binding`, `0006_customer_invitations` and `0007_notification_delivery`, and regression tests are prepared. `npm run typecheck` passes locally. Local migrations, build, lint and all 193 regression tests passed; see [verification](api-integration.md#handoff-and-release-status). The real Google sign-in flow remains unverified because client credentials are absent. The committed `openapi.json` is regenerated from route definitions and passes `npm run openapi:check`.

Dependencies are installed from the lockfile; typecheck and OpenAPI drift checks pass. The next provider verification must exercise Google sign-in with a configured client. Apply the migrations to the target database before deploying schema-dependent code. Expired OAuth-state and rate-limit cleanup is implemented by the [maintenance worker](jobs.md).

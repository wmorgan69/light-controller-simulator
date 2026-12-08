# Accounts and gateway

## Table of contents

- [Responsibilities](#responsibilities)
- [Sign-in and server-side sessions](#sign-in-and-server-side-sessions)
- [Hosted MFA popup contract](#hosted-mfa-popup-contract)
- [HTTP routes](#http-routes)
- [Identity and MFA claims](#identity-and-mfa-claims)
- [Invitations and disabling accounts](#invitations-and-disabling-accounts)
- [Persistence and configuration](#persistence-and-configuration)
- [Source map and validation](#source-map-and-validation)
- [Operational limitations](#operational-limitations)

## Responsibilities

The Accounts API owns local user profiles, provider identity links, account status, account administration, audit records and the session-revocation outbox. Auth0 owns credentials, Universal Login and MFA. Building membership and building invitations belong to Building Control, not Accounts. The gateway is the browser's backend-for-frontend (BFF): it manages OIDC, encrypted server-side sessions, static assets and authenticated API proxying.

![Compose deployment showing the browser, gateway, three APIs, external Auth0, database and persistent gateway keys.](../assets/diagrams/infrastructure-compose.svg)

See the [SPA technical guide](spa-shell.md) for frontend composition and navigation, the [development guide](development-environment.md#deployed-compose-services) for actual containers and ports, and the [accounts specification](../plans/accounts-and-sign-in-spec.md) for the broader contract. This guide describes implemented behavior, not the proposed self-service sign-up flow.

## Sign-in and server-side sessions

1. Selecting **Sign in** opens a same-origin `GET /auth/login` request in a separate browser window with `popup=1` and an optional local `returnUrl`. The original page remains open and checks the same-origin session endpoint until sign-in completes. If the popup is blocked or closed, the page offers retry and a full-page sign-in fallback. The gateway rejects nonlocal return paths and unsupported `stepUp` or `popup` values.
2. Auth0 completes authorization-code sign-in with PKCE. The gateway requests the configured API audience and `openid`, `profile`, `email` and `offline_access` scopes.
3. During the validated callback, the gateway sends the access token to Accounts `POST /api/accounts/sync`. Only a previously linked, eligible invited or active identity can synchronize; arbitrary Auth0 users are not automatically registered.
4. Accounts updates the profile and activation state, records the sign-in and ensures Auth0 metadata contains the local account ID. If this requires a new token, the gateway attempts token refresh and verifies the repaired identity before establishing the session. The deployed MFA Action rejects gateway refresh grants, so such a repair can require another explicit sign-in.
5. The callback stages an encrypted ticket in PostgreSQL and redirects to same-origin `GET /auth/complete?flow=<generation>`. Only that request consumes the flow and installs the HttpOnly session cookie, after the browser's Lax cookies are available again. A protected popup marker makes successful popup completion return a noncached, nonce-CSP close page; normal full-page sign-in redirects to the validated local return path. No access or refresh tokens are returned to JavaScript.
6. API proxy requests use the server-held access token. Before forwarding, the gateway checks active account status through Accounts, caching an accepted or rejected result for 60 seconds; an unavailable status check returns `503` without forwarding. Each API still validates its JWT and endpoint authorization.

Each browser gets a random, HttpOnly, 30-day, `SameSite=Lax` flow cookie (`__Host-devices_flow`, Secure, in production; `devices_flow` in HTTP Development/Testing). Initial login establishes and verifies this cookie through a same-origin redirect before starting OIDC. Disabled cookies produce sign-in recovery rather than a redirect loop. Each authorization atomically replaces that browser's pending generation in PostgreSQL; only the newest generation may stage or consume a result. The browser identifier and generation also travel in protected OIDC state, so staging does not depend on either Lax cookie being sent on production cross-site `form_post`. Neither callback nor completion reissues the browser cookie.

Every authenticated cookie request must present the browser cookie recorded in its server-held ticket **and** match that browser's persistent current session key. Two first-visit responses may establish different browser identifiers; a delayed session cookie for identifier A is rejected when identifier B is current in the browser, even if A's ticket still exists. Within B, a noncurrent key is rejected even if its ticket has not been deleted. This race may require signing in again, but cannot authenticate as the stale account. Legacy tickets without a persistent browser relationship fail closed and require fresh sign-in.

```mermaid
sequenceDiagram
    participant B as Main browser page
    participant P as Sign-in popup
    participant G as Gateway
    participant I as Identity provider
    B->>P: Open isolated popup from the Sign in gesture
    P->>G: Login, establish flow cookie, register newest generation
    G-->>P: OIDC challenge with protected browser, generation and popup marker
    P->>I: Authorization with PKCE
    I->>G: Validated form_post, Lax cookies may be absent
    G->>G: Stage encrypted ticket for newest generation
    G-->>P: Redirect to same-origin /auth/complete
    P->>G: Complete with flow cookie and actual session cookie
    G->>G: Lock browser row, recheck authenticated predecessor and current key
    G->>G: Consume generation, replace ticket and persistent current key atomically
    G-->>P: HttpOnly session cookie and isolated close page
    P-->>B: Close popup
    B->>G: Poll same-origin /auth/session and bootstrap account
    B->>G: Authenticated request with browser and session cookies
    G->>G: Check ticket/browser binding AND persistent current key
    B->>G: CSRF-protected POST /auth/logout with local landing return URL
    G->>G: Revoke matching local session and fence pending authorization
    G-->>B: Provider logout URL
    B->>I: Replace current tab with provider logout
    I-->>B: Return through /auth/signed-out to landing page
```

Reauthentication, including MFA, captures the predecessor key, provider subject and local account ID in protected state and rejects a different provider identity or local account. Completion requires that exact authenticated predecessor; only cross-site callback staging may omit it. An initial signed-out flow cannot replace an authenticated cookie or an already-current persistent session. A browser-row-locked transaction consumes the latest generation, conditionally deletes the active, unexpired same-account predecessor, inserts the replacement ticket and advances the persistent current key. Failed checks roll back together and issue no session cookie. Duplicate, superseded or expired callbacks/completions cannot erase or overwrite a newer login, even if the callback has no current principal.

Tickets have a server-held UUIDv7 session-family identifier. Same-account step-up preserves the family; initial login establishes a new family, even for the same account. Logout locks the same browser row and revokes its current ticket only when its account and family match the authenticated logout request, then fences pending authorization. Thus an old logout request authenticated before popup replacement revokes that family's successor, while never revoking an unrelated newer login. A stale-family logout suppresses its handler's queued renewal but issues no cookie deletion that could erase the newer login. If logout wins first, completion cannot consume the fenced generation or deleted predecessor.

Cookie issuance uses a fresh, write-only `CookieAuthenticationHandler` with the normal cookie format, policy and ticket store. The original handler is signed out to suppress queued renewal; the fresh handler stores the transaction's pre-persisted replacement key instead of renewing the original handler's cached predecessor key. Normal flows expire after ten minutes; popup flows after two minutes.

The cookie ticket has an eight-hour sliding lifetime, but this does not guarantee eight hours of uninterrupted access: token refresh may fail earlier. The gateway tries refreshing when the access token has no more than two minutes remaining; the current Auth0 Action deliberately denies all gateway refresh grants, requiring sign-in again. A failed refresh revokes only the still-current browser ticket under the browser lock, allowing a fresh sign-in without revoking a concurrently installed successor. A delayed sliding renewal of a revoked ticket is discarded without setting a stale cookie or recreating the ticket. There is no unauthenticated fallback.

The SPA also sends `X-Expected-Session` on protected requests. A mismatch returns `409` with `session_context_mismatch` before forwarding; the client hides protected content and rechecks identity without replaying the rejected request. Headerless legacy clients do not receive that binding protection. Unsafe API and logout requests additionally require exactly one `X-CSRF: 1` header.

## Hosted MFA popup contract

Hosted verification keeps the initiating page in place and uses authenticated same-origin polling, not cross-window messages.

1. In a user gesture, open a blank popup and retain its window reference for focus, close and cancellation controls. Apply noopener semantics by setting `popup.opener = null` and checking it **before any provider navigation**; fail closed if isolation fails. Using the `window.open` `noopener` feature instead would discard the reference needed by these controls. Neither Auth0 nor a downstream federated page receives an opener.
2. From the same-origin opener, send `POST /auth/mfa/popup` with the session cookie, exactly one `X-CSRF: 1`, the current `X-Expected-Session`, and JSON `{"requestId":"<nonce>"}`. Generate a fresh 32-byte cryptographic nonce, encoded as canonical unpadded base64url (43 characters), for each attempt.
3. On `200`, navigate only the retained popup to the returned `authorizationUrl`. This is the configured provider authorization URL with PKCE and protected OIDC state, not an access token. The request creates the usual OIDC correlation and nonce cookies. Auth0 is asked for the MFA ACR `http://schemas.openid.net/pape/policies/2007/06/multi-factor`.
4. The callback only stages the encrypted account-bound result and attempts to close itself. It never writes a session cookie or signals an opener. A recoverable provider failure marks that generation failed without changing the existing session. The completion document is noncached, no-referrer, nonframeable and protected by a nonce-based CSP.
5. The initiating page sends `POST /auth/mfa/popup/status` with the same request ID, session cookie, `X-CSRF: 1` and current `X-Expected-Session`. Polling requires the original requester session key and account as well as the browser-flow cookie. A ready result is consumed atomically with predecessor revocation and replacement-ticket insertion, and only this authenticated poll rotates the cookie and request binding.

```json
{"status":"pending"}
```

Other statuses are `completed` and `failed`; raw provider errors, tokens, account IDs and request-binding values are never included. Unknown, superseded, consumed, expired or wrong-requester attempts return `failed`. There is no unauthenticated popup completion endpoint. The normal-login completion endpoint cannot consume a popup generation.

The client polls sequentially, at 500 ms intervals after each response, with a ten-second per-request bound and a two-minute overall deadline. It ignores window messages and late results after cancellation, timeout, unmount or scope replacement. **`completed` means only that OIDC and session replacement completed; it does not assert MFA authorization.** Bootstrap `/auth/session-context`, confirm the same account, and re-read the relevant API capabilities before enabling privileged operations. APIs decide authorization from validated access tokens, never the ID token or polling status. Do not automatically replay a mutation or save a retained draft.

Start and polling errors are explicit: `401` if unauthenticated, `403` for missing/invalid CSRF, `400` for missing/malformed session header or request ID, and `409` for a changed expected session or missing browser-flow cookie on polling. Starting authorization for a new browser identifier returns `429` at the configured storage cap. HTTP/network errors, popup blocking/closure, invalid state and timeout provide explicit retry recovery, never claimed success. Closing/cancelling stops polling and closes the retained window; a later callback can only stage a result, not change the browser session. Cancellation cannot roll back a poll already committed on the server: recheck session state before the next protected operation. Starting another attempt supersedes the abandoned generation; expiry and bounded cleanup remove abandoned encrypted results.

```mermaid
sequenceDiagram
    participant O as Same-origin opener
    participant P as Retained popup
    participant G as Gateway
    participant A as Auth0
    O->>P: Open blank window, set opener to null
    O->>G: POST /auth/mfa/popup + CSRF + expected session + nonce
    G-->>O: authorizationUrl and correlation cookies
    O->>P: Navigate to authorizationUrl
    P->>A: Hosted verification
    A->>G: OIDC callback with protected predecessor/account state
    G->>G: Stage encrypted result for latest browser generation
    G-->>P: Isolated completion document, close self
    O->>G: POST status + CSRF + expected session + nonce
    G->>G: Check requester, consume generation, revoke predecessor, insert ticket atomically
    G-->>O: completed + replacement HttpOnly cookie
    O->>G: Bootstrap session and recheck API capabilities
```

## HTTP routes

Accounts routes below are API-local and retain the same `/api/accounts/*` path through the gateway.

| Route | Authorization and behavior |
|---|---|
| `POST /api/accounts/sync` | Authenticated identity; synchronizes an eligible linked account. Returns `403` for ineligible identity, `409` for profile conflict and `502` for provider failure. |
| `GET /api/accounts/me` | Authenticated, active local account; returns profile, status and effective token permissions. |
| `GET /api/accounts/users` | `accounts:admin` and its MFA policy; bounded offset/limit account listing. Offset defaults to zero, limit defaults to 50 and is clamped to 1–100; the response includes `users`, `offset`, `limit` and the total matching account count. The shell displays 50 users per page. |
| `GET /api/accounts/users/{userId}` | Same administrator policy; returns one account or `404`. |
| `POST /api/accounts/users/invitations` | Same administrator policy; creates or resumes an invitation and optionally grants the `buildings:create` permission through the configured Building Creator role, returning `201`, or reports conflict/provider failure. |
| `POST /api/accounts/users/{userId}/resend-invitation` | Same administrator policy; requests another email for a complete pending invitation and returns `202`, `404`, `409`, `429` or `502`. |
| `POST /api/accounts/users/{userId}/disable` | Same administrator policy; records disable and queues revocation, returning `202`. An incomplete invitation returns `409`. |
| `POST /api/accounts/users/{userId}/enable` | Same administrator policy; returns `204` on success. Pending revocation returns `503` and keeps the account disabled. |
| `POST /internal/accounts/invitations` | Machine token with `accounts:invite`; idempotent email-based account provisioning for Building Control. No public gateway proxy route. |
| `GET /health/ready` | Anonymous API-local readiness; includes revocation-worker health and returns `503` while unhealthy. |
| `GET /health/live` | Anonymous API-local liveness, without account data or a full readiness guarantee. |

Development also exposes Accounts' anonymous API-local `/openapi/v1.json`; the gateway does not currently publish it. See [Accounts.http](../../src/accounts/api/Accounts.http) for request examples.

Gateway authentication and session routes:

| Route | Purpose |
|---|---|
| `GET /auth/login` | Start OIDC; `stepUp=mfa` requests the exact MFA ACR and `popup=1` marks a successful initial-login completion for popup close. |
| `POST /auth/mfa/popup` | Authenticated hosted verification start; mandatory CSRF and expected-session headers; returns the provider authorization URL. See [popup contract](#hosted-mfa-popup-contract). |
| `POST /auth/mfa/popup/status` | Authenticated, CSRF/session-bound, bounded completion polling; atomically installs a ready result only for its requesting session/account. |
| `/auth/callback` | OIDC handler callback, not an application password endpoint. |
| `GET /auth/complete?flow=<generation>` | Consumes a normal-login result using same-origin Lax cookies; popup-marked completions install the session and return an isolated close page. Invalid/stale attempts redirect to explicit sign-in recovery without changing the session. |
| `GET /auth/session` | Non-cacheable boolean authentication status; does not establish account identity or authorization. |
| `GET /auth/session-context` | Authenticated, noncached local account ID and expected-session binding for the SPA. |
| `POST /auth/logout` | Authenticated, CSRF-protected local session termination; returns provider logout information or explicit provider-unavailable recovery. |
| `GET /auth/signed-out` | Validates the local return target after provider logout. |
| `GET /auth/sign-in-failed` | Safe sign-in recovery without raw provider errors. |
| `DELETE /internal/sessions/users/{userId}` | Bearer policy `sessions:revoke`; deletes the user's gateway tickets. Intended for Accounts' dedicated revocation client; not a public API proxy route. |

The gateway proxies `/api/accounts/*` unchanged, `/api/building-control/*` to Building Control `/api/*`, and `/api/instrumentation/*` to Instrumentation `/api/*`. Static documents are not authorization grants. NGINX strips browser Authorization headers, injects a private ingress credential, and rejects unexpected Host/forwarding headers. The gateway attaches its own bearer token; APIs enforce their own policies.

## Identity and MFA claims

- Provider identity is keyed by `issuer` and `subject` in `accounts.user_identity`, independent of the local UUID in `accounts.user_account`. The database does not use a provider-specific `auth0_subject` column.
- The account-ID Action copies trusted application metadata to `https://devices.example/user_account_id` in the access token. Building authorization accepts one nonempty, canonical UUID claim and rejects machine tokens; request bodies and unnamespaced browser values are not identity proof.
- The MFA Action reuses a completed Auth0 session authentication method named `mfa`, or enforces MFA before token issuance for privileged roles and explicit step-up. It issues `https://devices.example/mfa_authenticated: true` in the access token. There is no additional application MFA-freshness window.
- Building editor reads and local editing require the editor role but do not require MFA. The dashboard opens the details fields immediately and opens the design editor directly for an authorized editor or owner. Save and other protected mutations are independently enforced by the API; when an access token lacks verified MFA, the UI retains the draft through hosted verification and requires an explicit user retry. Verification never replays a mutation.
- Privileged permission authorization and Accounts sync retain legacy compatibility with `https://devices.example/mfa_required=true`, in addition to verified proof. This is a separate policy, not evidence that the building gate accepts the legacy marker. Its safety depends on trusted issuer configuration enforcing the challenge before issuing that marker.
- MFA displayed at login or present only in an ID token does not establish API authorization. APIs rely on validated access-token claims, not client-side state.

Keep the account-ID Action before the MFA Action and the MFA Action last in the tenant Login flow; audit other tenant MFA rules for conflicting behavior. Changing source or rebuilding Docker does not deploy Auth0 Actions. Follow the [Auth0 setup and update instructions](development-environment.md#auth0-setup-and-first-administrator), deploy the current Action and sign in again to obtain new claims. Successful, cancelled, failed and reused-session MFA flows need real tenant validation.

## Invitations and disabling accounts

Administrator invitations create or resume a local `invited` account, ensure its Auth0 identity and metadata, optionally assign the configured Building Creator Auth0 role when `canCreateBuildings` is true, and request a password-change email through the configured Auth0 database connection. Before assignment, Accounts verifies that the role has exactly one permission, `buildings:create` on `Security:Audience`; a mismatch fails closed. Provider transport failures and timeouts are reported through the invitation's provider-error response. The role grants only `buildings:create`; the creator becomes owner of buildings they create. This does not grant access to existing buildings, which remains a separate building-owner invitation. The option defaults to false for API callers that omit it. The invite form enables it by default and lets an administrator turn it off. Invitations do not return a password or pretend a generated URL was delivered. Retrying the same email resumes incomplete provisioning; role assignment is repeated safely before email completion, and provider failures are reported explicitly.

Resend requires status `invited`, a linked identity for the configured issuer and the initial email-sent marker. A missing user returns `404`; a non-pending account returns `409` with type `urn:devices:problem:invitation-not-pending`, and incomplete setup returns `409` with type `urn:devices:problem:incomplete-invitation`. For incomplete setup, retry the original invitation form with the same email rather than using resend. Resend does not create identities or change permissions. A per-user, database-backed 60-second cooldown includes the initial email-sent time and every reserved resend attempt, including failed or uncertain provider requests; throttling returns `429` with type `urn:devices:problem:invitation-resend-rate-limited`. `502` means the provider request failed or delivery is uncertain. `202` means the provider accepted an email request, not that it was delivered. The per-user lock serializes resends with activation and disabling, and a durable audit event records actor, action and target before the provider call without recording email or provider payload. Browser requests through the gateway require its usual CSRF header.

```mermaid
sequenceDiagram
    participant A as Administrator
    participant S as Shell invite form
    participant C as Accounts API
    participant I as Auth0
    A->>S: Invite with Can create buildings choice
    S->>C: POST invitation (canCreateBuildings)
    C->>I: Ensure invited identity and account metadata
    opt canCreateBuildings is true
        C->>I: Read Building Creator role permissions
        C->>C: Require only buildings:create on Security:Audience
        C->>I: Assign Building Creator role
    end
    C->>I: Request password-change email
    opt Resend a complete pending invitation
        A->>C: POST resend-invitation
        C->>C: Lock user and reserve cooldown in audit
        C->>I: Request password-change email
        C-->>A: 202 request accepted, delivery not guaranteed
    end
    Note over A,I: Existing-building access remains a separate building-owner invitation
```

Building Control uses a separate `accounts:invite` M2M client for internal provisioning. Account provisioning does not itself grant building access: Building Control maintains and accepts its own building invitations. Existing complete, active or disabled accounts are not modified by internal provisioning.

Disabling commits the local disabled status and an outbox item. A background worker processes up to 100 pending items per pass, every five seconds, blocks the Auth0 user, revokes provider refresh tokens and deletes gateway sessions, then marks the item complete. Failures remain queued with explicit worker-health failure; re-enabling is blocked until revocation completes. Local disable and remote side effects are not one distributed transaction, and the gateway's status cache means rejection is not an instantaneous cross-service guarantee.

Initial administrator bootstrap is a separate operator command, guarded by an advisory lock and a check for an existing active administrator. Use the documented [bootstrap procedure](development-environment.md#auth0-setup-and-first-administrator), not direct database edits or a public registration endpoint.

## Persistence and configuration

| Schema or storage | Ownership |
|---|---|
| `accounts.user_account` | Local profile, email verification, status and invitation progress. |
| `accounts.user_identity` | Provider issuer/subject links to local accounts. |
| `accounts.session_revocation` | Durable pending/completed revocation work. |
| `accounts.audit_event` | Account audit events; bounded 90-day retention maintenance. |
| `gateway.session_ticket` | Encrypted server-side authentication ticket and token storage. |
| `gateway.browser_sign_in` | Latest browser generation, encrypted request/result snapshot, deadline and consumption state. |
| `gateway.browser_session` | Persistent browser relationship and authoritative current ticket, shared lock for completion and logout. |
| `gateway-keys` volume | Persisted Data Protection keys needed to read encrypted tickets. |

Both schemas have version markers and separate runtime/migration credentials; their stores initialize schemas at startup, unlike the separate control/telemetry one-shot initializers. Gateway migrations [002](../../database/gateway/002_browser_sign_in.sql) and [003](../../database/gateway/003_browser_session.sql) run under an advisory transaction lock. Version 3 preserves established ticket records, assigns UUIDv7 families, adds timestamped browser state and clears in-flight version-2 flows because they lack the new persistent fence. Preserved unbound tickets cannot authenticate; users must sign in again. Restart all gateway instances together: older binaries reject version 3. Roll back application/database versions only through a compatible backup or coordinated migration, never by dropping live tickets.

The encrypted pending ticket is an intentional historical request/result snapshot, protected separately from authoritative sessions; consumption clears it. `Security:MaxBrowserFlows` (default 10,000; valid range 1–100,000) bounds the total admitted browser-state rows, including authenticated browsers. Admission is serialized across replicas with a PostgreSQL advisory transaction lock. At capacity, admission reclaims up to 1,000 expired idle browser rows, including their expired flows, before checking again; remaining excess is reclaimed on subsequent attempts. New authorization returns `429` if still full; an existing admitted browser may replace its single pending generation without allocating another row. Anonymous browser state expires with its flow (ten minutes, or two for popup); established browser state retains a 30-day deadline. Existing ten-minute maintenance deletes at most 1,000 expired tickets, 1,000 expired flows and 1,000 expired idle browser rows per pass. Neither cleanup path removes a current ticket or a live flow. A deleted/expired generation can never be consumed. See the [Accounts schema](../../database/accounts/001_initial.sql), [Gateway schema](../../database/gateway/001_initial.sql), [Gateway ERD](../../database/gateway/erd.mmd) and [backup guidance](development-environment.md#backup-and-restore). Preserve gateway keys alongside compatible database backups; losing them can invalidate stored sessions.

Login and popup starts share admission limits; rejected requests return `429`. In the supplied Compose topology NGINX partitions a 60/minute leaky bucket (burst 59, no delay) by its actual TCP remote address and the syntactically valid development `devices_flow` cookie. Missing or malformed cookies share one bootstrap bucket per address, covering initial login before a cookie exists. Every start also meets an address-wide 600/minute bucket (burst 599, no delay), bounding cookie churn and bootstrap traffic. The gateway sets `BrowserFlowAdmission:Mode=Ingress` to avoid imposing its peer limit on all browsers behind NGINX. NGINX rejects a named set of forwarding headers and does not use them to identify a client; the gateway rejects forwarding headers including other `X-Forwarded-*` names and requires the ingress secret. No real-IP or forwarded-header trust is configured.

The flow cookie is an opaque, client-controlled partition hint, not proof of issuance, authentication or authorization. A client can forge or cycle identifiers, deliberately exhaust another known identifier's budget, or exhaust the shared address backstop; Docker NAT, another proxy or shared NAT can cause unrelated browsers to share that backstop. This mitigates ordinary per-browser interference, not hostile denial of service. Neither limiter validates a session or weakens login, MFA, CSRF, session binding or API permission checks.

Other deployments default to `BrowserFlowAdmission:Mode=Peer`, a per-gateway-process fixed window of 60/minute per immediate TCP peer, with no queue. This is appropriate only where the peer is the individual client; a reverse proxy makes its clients share a budget. Set `Ingress` only when every path to the gateway has bounded ingress admission and direct access remains restricted with the ingress secret and network controls. A different ingress must authenticate any upstream client-address information at its own trust boundary, never trust arbitrary client headers, and cover both `/auth/login` and `/auth/mfa/popup`. Neither mode is a distributed per-user limit; replicas, distributed sources, shared NAT, legitimate bursts and exhaustion of the database cap can still deny service. Monitor capacity and use additional production abuse controls.

Key configuration groups:

| Component | Required configuration |
|---|---|
| Shared JWT validation | `Security:Authority`, `Security:Audience`; HTTPS metadata is required outside Testing. |
| Accounts persistence | `ConnectionStrings:Accounts`, `ConnectionStrings:AccountsMigrations`. |
| Accounts provider administration | `Auth0:Domain`, `Auth0:ClientId`, `Auth0:ManagementClientId`, `Auth0:ManagementClientSecret`, `Auth0:ManagementAudience`, `Auth0:DatabaseConnection`, `Auth0:AdminRoleId`, `Auth0:BuildingCreatorRoleId`. |
| Revocation worker | `Auth0:SessionRevocationClientId`, `Auth0:SessionRevocationClientSecret`, `Gateway:InternalBaseUrl`. |
| Gateway OIDC and storage | `Auth0:Domain`, `Auth0:ClientId`, `Auth0:ClientSecret`, `ConnectionStrings:Gateway`, `ConnectionStrings:GatewayMigrations`, `DataProtection:KeysPath`, `Accounts:BaseUrl`. |
| Gateway hosting/proxy | `DevelopmentProxy:IngressSecret`, `Sites:BuildingControl`, `Sites:Instrumentation`, `ReverseProxy`. |
| Gateway flow admission | Optional `Security:MaxBrowserFlows` (10,000 by default); new browser authorization returns `429` at capacity. `BrowserFlowAdmission:Mode` defaults to `Peer` (60/minute per TCP peer). Compose sets `Ingress`: NGINX uses 60/minute per address and flow-cookie hint (or bootstrap), plus 600/minute per address, with bursts of 59 and 599 respectively. Use `Ingress` only with bounded ingress limiting and restricted gateway access. |

The [Compose configuration](../../deploy/docker/compose.yaml) maps these to environment variables; the [development guide](development-environment.md) covers private `.env` setup. Do not copy secret values, tickets, token contents or account payloads into documentation or logs.

## Source map and validation

| Source | Responsibility |
|---|---|
| [AccountsEndpoints.cs](../../src/accounts/api/Endpoints/AccountsEndpoints.cs) | Public/internal account HTTP contracts. |
| [AccountsService.cs](../../src/accounts/api/Services/AccountsService.cs) | Invitation, enable/disable and bootstrap orchestration. |
| [AccountsStore.cs](../../src/accounts/api/Persistence/AccountsStore.cs) | Transactional accounts, identity, audit and revocation persistence. |
| [IdentityProviderAdmin.cs](../../src/accounts/api/Services/IdentityProviderAdmin.cs) | Auth0 administration and email requests. |
| [SessionRevocationWorker.cs](../../src/accounts/api/Services/SessionRevocationWorker.cs) | Outbox processing, health and audit maintenance. |
| [Gateway Program.cs](../../src/gateway/Program.cs) | Authentication, ingress checks, CSRF, account-status checks and proxy registration. |
| [BffSecurity.cs](../../src/gateway/Services/BffSecurity.cs) | OIDC events, refresh handling, cookie validation and active-status cache. |
| [HostedMfaPopup.cs](../../src/gateway/Services/HostedMfaPopup.cs) | Session-bound popup initiation and trusted callback completion document. |
| [BrowserSignIn.cs](../../src/gateway/Services/BrowserSignIn.cs) | Persistent browser cookie, same-origin completion and issuance of already-persisted replacements. |
| [PostgresBrowserSignInStore.cs](../../src/gateway/Persistence/PostgresBrowserSignInStore.cs) | Generation fencing, encrypted staging and transactional predecessor/session replacement. |
| [PostgresTicketStore.cs](../../src/gateway/Persistence/PostgresTicketStore.cs) | Encrypted session storage, renewal and revocation. |
| [PermissionAuthorization.cs](../../src/shared/Devices.Security/PermissionAuthorization.cs) | JWT validation and shared permission/identity/MFA helpers. |

Accounts and gateway tests live under [tests/accounts/api](../../tests/accounts/api/) and [tests/gateway/Devices.Gateway.Tests](../../tests/gateway/Devices.Gateway.Tests/). Use the [solution validation commands](../README.md#testing) with isolated PostgreSQL test databases, never development data. `npm run test:standalone` covers the Auth0 Actions and gateway browser helpers. Documentation link/schema inspection is not live Auth0 or security certification.

With Docker and the local `devices-nginx:latest` image available, `python tests/deployment/nginx-browser-flow.test.py` exercises the ingress through a uniquely published loopback port and removes its isolated containers and network. Its gateway is a header-checking stub, not an authentication or MFA end-to-end test.

For focused gateway validation, set `DEVICES_GATEWAY_TEST_CONNECTION_STRING` (`gateway_app`) and `DEVICES_GATEWAY_MIGRATION_TEST_CONNECTION_STRING` (`gateway_migrator`) to an isolated `devices_accounts_test_*` database, then run:

```powershell
dotnet test tests\gateway\Devices.Gateway.Tests\Devices.Gateway.Tests.csproj --no-restore --verbosity minimal
```

`BrowserSessionHttpPostgresTests` uses real HTTP, the real cookie handler and PostgreSQL. It holds a committed first-visit completion response until another browser identifier's completion arrives, checks noncurrent and missing-browser cookies, verifies real-handler replacement, and orders authenticated logout against same-family replacement and an unrelated login. Provider callback staging is driven through the OIDC events with already-validated test identities; this is not live Auth0 validation.

## Operational limitations

The default deployment is local development, not a production reference: internal API traffic is HTTP, credentials use development setup mechanisms, and account disable/revocation is asynchronous. Cookie security and OIDC response modes differ between HTTP Development/Testing and secure deployments. Provider-side SSO may remember a previous user; local sign-out and remote Auth0 logout are distinct operations. Real provider availability, MFA cancellation, cross-tab identity switching and revocation recovery require separate end-to-end verification.

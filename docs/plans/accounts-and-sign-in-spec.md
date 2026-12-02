# Accounts, sign-in and service split specification

**Status: account and building-access implementation, including the map dashboard, is under validation and review.** Building membership, invitations and the dashboard are implemented. Real Auth0 sign-in, the real tile-provider/network path, the current full Compose smoke test, and browser/UX validation remain unverified. This document records the agreed direction for accounts, sign-in, JWT-protected APIs and splitting the web applications into separate site and API services. The service/site split, Accounts API/Auth0 BFF, JWT permission authorization, shell and account-management UI, and MQTT TLS are implemented.

## Table of contents

- [Purpose and scope](#purpose-and-scope)
- [Current baseline](#current-baseline)
- [Agreed decisions](#agreed-decisions)
- [Proposed architecture](#proposed-architecture)
- [Sign-in and session flow](#sign-in-and-session-flow)
- [Accounts service](#accounts-service)
- [Data and database](#data-and-database)
- [API authorization](#api-authorization)
- [Service-to-service access](#service-to-service-access)
- [MQTT transport security](#mqtt-transport-security)
- [Sites and dashboard](#sites-and-dashboard)
- [Building access (phases 7-8)](#building-access-phases-7-8)
- [Local development and testing](#local-development-and-testing)
- [Acceptance criteria](#acceptance-criteria)
- [Delivery sequence](#delivery-sequence)
- [Deferred items](#deferred-items)
- [Related documentation](#related-documentation)

## Purpose and scope

Add user accounts and authenticated access to the Building Control and Lighting Instrumentation applications:

- A new **accounts service** that owns users and their sign-in identities and exposes the signed-in user's profile.
- **Auth0** as the identity provider using OpenID Connect, with access tokens issued as JWTs.
- Splitting each existing web application into a **site** (static frontend) and an **API** service. Every API validates a JWT on every endpoint except explicitly anonymous health endpoints.
- A **shell site** that handles sign-in and presents the authorized building dashboard, links to both existing sites, and provides building and invitation actions.
- **TLS** for the existing authenticated MQTT broker.
- **Building access:** users can belong to several buildings with a role in each, and building owners can invite other users. See the implemented [building access](#building-access-phases-7-8). Multiple-building support in phase 6 is implemented.

Out of scope: production hosting, multi-tenant organizations, physical device integration, translations, and non-English UI. These remain covered by the [production IoT architecture proposal](../infrastructure/production-iot-architecture.md#user-accounts-and-sign-in).

## Current baseline

- [Building Control](../technical/building-control.md) is an API process: simulator connector, MQTT publisher, building editor and `/api/*` endpoints. Its separate React site is served by the gateway.
- [Lighting Instrumentation](../technical/building-instrumentation.md) is an API process: MQTT subscriber, HTTP snapshot poller and `/api/*` read endpoints. Its separate React site is served by the gateway.
- The gateway performs Auth0 sign-in and keeps the encrypted ticket and tokens in the `gateway` schema. The Accounts API owns invite-only user identity, MFA gating, session-revocation outbox and audit records in the separate `accounts` schema. Both device APIs validate JWTs through `Devices.Security` and use permission policies with authenticated fallback authorization; only `/health/live` is anonymous. The gateway strips client authorization/forwarding headers before attaching the signed-in user's access token. The Instrumentation poller uses its own Auth0 M2M client restricted to `simulator:read`.
- The [development environment](../technical/development-environment.md) runs the APIs, gateway, PostgreSQL 18, Mosquitto and loopback-bound NGINX with Docker Compose. Browsers use one origin, `http://localhost:5080/`: Building Control is at `/building-control/` and Instrumentation at `/instrumentation/`. Port `5081` is retired.
- PostgreSQL uses one `devices` database with four isolated schemas: `control`, `telemetry`, `accounts` and `gateway`. Accounts and Gateway have separate runtime roles from their migration owners; audit rows are immutable to `accounts_app` except through its bounded retention function. UUIDv7 primary keys and `set_updated_at()` triggers are used.
- MQTT uses TLS with per-application credentials and topic access control lists.
- Instrumentation polls Building Control's HTTP API over the internal Compose network at `simulator-api:8080` using a cached M2M access token; browser requests use the gateway prefixes `/api/building-control/*` and `/api/instrumentation/*`.

Phase 1's private development ingress credential is not user authentication. The gateway requires a BFF session for browser API routes. The shell at `/` offers sign-in and, after authentication, the membership-filtered building dashboard; `/users` provides administrator invitation and account management.

## Agreed decisions

| # | Decision | Choice |
|---|---|---|
| 1 | Browser token handling | Backend-for-frontend (BFF): a gateway holds tokens server-side; the browser receives only an HttpOnly session cookie. |
| 2 | Roles and permissions | Auth0 role-based access control (RBAC) for system-wide permissions, issued in the access token's `permissions` claim. In the [building access](#building-access-phases-7-8) phases, roles for individual buildings are stored locally and replace the building-related permissions. |
| 3 | Initial permissions | User permissions: `telemetry:read`, `simulator:read`, `simulator:mutate`, `building:edit`, `accounts:admin`. Machine-only permission: `sessions:revoke`. The building access phases add `buildings:create` and the machine-only `accounts:invite`. |
| 4 | Account access | Invite-only. Self sign-up is disabled; users with `accounts:admin` invite users. |
| 5 | Local orchestration | Keep Docker Compose and NGINX; add the new services to Compose. |
| 6 | Accounts data | A new `accounts` schema and `accounts_app` role in the existing `devices` database. |
| 7 | Existing local access policies | Replaced by tested JWT permission policies in phase 3; obsolete local mutation/editor policy configuration is removed. The gateway retains its separate ingress credential for the NGINX-to-gateway boundary. |
| 8 | MQTT | Add TLS to the existing authenticated broker as part of this work. |
| 9 | Instrumentation polling | An Auth0 machine-to-machine (M2M) client using the client-credentials grant, granted only `simulator:read`. |
| 10 | Identity linkage | Sign-in identities are stored separately from users and keyed by the token issuer and subject, so other OpenID Connect providers can be added later. |
| 11 | Browser port | One origin on `http://localhost:5080/`. Port `5081` is retired with no redirect because the environment is not live. |
| 12 | Sign-in without Auth0 | No sign-in bypass in the gateway. Automated tests and CI smoke tests use a local test OpenID Connect issuer configured as the gateway's authority; interactive development uses an Auth0 development tenant. |
| 13 | Auth0 API audiences | One shared audience for all APIs; permissions distinguish what each caller can do. |
| 14 | Multi-factor authentication | Required for users with `accounts:admin` or `building:edit`; optional for others. In the building access phases, editor and owner actions require an MFA-authenticated session; see [building roles](#building-roles). |
| 15 | Audit records | Stored in PostgreSQL for sign-ins, account administration and privileged mutations, with 90-day retention; see [audit records](#audit-records). |
| 16 | Per-building authorization | Implemented in phases 7-8 after multi-building support. Four roles for each building: viewer, operator, editor, owner. Owners invite users, including people without accounts, and can grant any role up to owner. Users with `buildings:create` become owner of the buildings they create. Building invitations expire after 7 days. See [building access](#building-access-phases-7-8). |

## Proposed architecture

```mermaid
---
config:
  theme: base
  themeVariables:
    darkMode: true
    primaryColor: '#1E293B'
    primaryTextColor: '#F8FAFC'
    primaryBorderColor: '#60A5FA'
    lineColor: '#60A5FA'
    edgeLabelBackground: '#1E293B'
    textColor: '#F8FAFC'
---
flowchart TB
  Browser("Local browser") -->|localhost:5080| Proxy("NGINX<br/>loopback ingress")
  Proxy --> Gateway("Gateway / BFF<br/>OIDC, session cookie, YARP")
  Gateway <-->|OIDC + refresh| Auth0("Auth0 tenant")
  Gateway -->|static assets| Sites("Sites<br/>shell, Building Control,<br/>Instrumentation")
  Gateway -->|Bearer JWT| AccountsApi("Accounts API")
  Gateway -->|Bearer JWT| ControlApi("Building Control API")
  Gateway -->|Bearer JWT| InstApi("Instrumentation API")
  InstApi -->|M2M JWT, simulator:read| ControlApi
  AccountsApi -->|Management API| Auth0
  AccountsApi -->|accounts_app| Database[("PostgreSQL · devices<br/>accounts, gateway, control, telemetry")]
  Gateway -->|gateway_app: sessions| Database
  ControlApi -->|control_app| Database
  InstApi -->|telemetry_app| Database
  ControlApi -->|MQTT over TLS| Broker("Mosquitto<br/>credentials + ACLs")
  Broker -->|MQTT over TLS| InstApi
  classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
```

### Proposed projects

| Project | Responsibility |
|---|---|
| `Devices.Gateway` | ASP.NET Core BFF: Auth0 OpenID Connect sign-in and sign-out, encrypted session cookie, token refresh, CSRF enforcement, and YARP routing to sites and APIs with the user's access token attached. |
| `Devices.Accounts.Api` | User provisioning on sign-in, `/me`, invitation and user administration through the Auth0 Management API. |
| `Devices.BuildingControl.Api` | The current Building Control endpoints, simulator connector, building editor and MQTT publisher, moved from `Devices.BuildingControl.Web`. |
| `Devices.Instrumentation.Api` | The current telemetry endpoints, MQTT subscriber and HTTP poller, moved from `Devices.Instrumentation.Web`. |
| `Devices.Security` | Shared JWT bearer and permission policy registration used by the Accounts API now and the other APIs in phase 3. |
| Sites | The two existing frontends plus a new shell site, built by Vite as static assets and served by the gateway or a static file host behind it. |

Phase 1 added `Devices.Gateway` and split the processes; phase 2 added `Devices.Security` and `Devices.Accounts.Api`, the Auth0 BFF flow, dedicated session storage, and the isolated `accounts`/`gateway` migrations; phase 3 applied JWT permissions to the device APIs, secured M2M polling, and added the append-only control audit log. Phase 4 adds the independently built shell and shared account header. Source folders are grouped by service under `src/accounts`, `src/building-control`, `src/instrumentation`, `src/shell`, `src/gateway`, and `src/shared`. The device projects still publish API-only assemblies (`Devices.BuildingControl.Api` and `Devices.Instrumentation.Api`), while Vite-built static sites are hosted by the gateway. `Devices.Contracts` and `Devices.Connectors.Simulation` are unchanged in role. [Devices.slnx](../../Devices.slnx), the [Dockerfile](../../Dockerfile), [Compose files](../../deploy/docker/compose.yaml) and tests include these boundaries.

### Browser origin and routes

The BFF session cookie requires the sites and APIs to share one browser origin. NGINX publishes a single loopback port (default `5080`) and forwards to the gateway, which routes by path:

| Path | Target |
|---|---|
| `/` | Shell site: sign-in and dashboard |
| `/users` | Shell site: administrator user management |
| `/building-control/` | Building Control site |
| `/instrumentation/` | Instrumentation site |
| `/auth/login`, `/auth/callback`, `/auth/logout` | Gateway sign-in endpoints |
| `/api/accounts/*` | Accounts API |
| `/api/building-control/*` | Building Control API |
| `/api/instrumentation/*` | Instrumentation API |

Both frontends now use `/building-control/` or `/instrumentation/` as their configurable asset base and use `/api/building-control/*` or `/api/instrumentation/*` for browser API requests. The gateway rewrites those API prefixes to the existing API-local `/api/*` routes. Port `5081` and its `DEV_INSTRUMENTATION_PORT` setting are removed from Compose, NGINX and current operating documentation.

## Sign-in and session flow

```mermaid
---
config:
  theme: base
  themeVariables:
    darkMode: true
    actorBkg: '#1E293B'
    actorBorder: '#60A5FA'
    actorTextColor: '#F8FAFC'
    actorLineColor: '#60A5FA'
    signalColor: '#60A5FA'
    signalTextColor: '#F8FAFC'
    noteBkgColor: '#1E293B'
    noteBorderColor: '#60A5FA'
    noteTextColor: '#F8FAFC'
    sequenceNumberColor: '#1E293B'
---
sequenceDiagram
  autonumber
  participant B as Browser
  participant G as Gateway (BFF)
  participant A as Auth0
  participant AC as Accounts API
  participant API as Building Control API
  B->>G: GET /auth/login?returnUrl=/
  G->>A: Authorization code + PKCE redirect
  A-->>B: Universal Login (MFA if enabled)
  B->>G: GET /auth/callback?code=...
  G->>A: Exchange code for ID, access and refresh tokens
  G->>AC: POST /api/accounts/sync (Bearer access token)
  AC->>A: Check and repair trusted account ID metadata
  AC-->>G: Active user and refresh-required flag, or rejection
  opt Metadata or access-token claim requires repair
    G->>A: Refresh access token using rotating refresh token
    G->>AC: Recheck refreshed Bearer token and account
    AC-->>G: Confirm matching account claim
  end
  G-->>B: Set HttpOnly session cookie, redirect to returnUrl
  B->>G: GET /api/building-control/controllers (cookie + CSRF header)
  G->>API: Forward with Bearer access token
  API-->>B: 200, or 401 / 403 problem details
```

- Use the authorization-code flow with PKCE through Auth0 Universal Login. The services never receive or store passwords; a username/password login endpoint is not provided.
- The gateway's session cookie is `HttpOnly`, `Secure` where TLS is used, `SameSite=Lax`, and encrypted with ASP.NET Core Data Protection. Data Protection keys are persisted to a volume so a gateway restart does not sign everyone out, and are never committed.
- Tokens remain server-side. The cookie contains only an opaque session identifier. The authentication ticket, which includes the access and refresh tokens, is kept in a server-side `ITicketStore` backed by a dedicated `gateway` schema and `gateway_app` role (see [gateway session store](#gateway-session-store)), not in the cookie. Tests verify that the cookie contains no tokens.
- Refresh tokens use Auth0 rotation; the gateway refreshes access tokens before expiry and signs the user out if refresh fails. Access tokens have a short lifetime (proposed 10 minutes or less).
- Install [`deploy/auth0/auth0-account-id-action.cjs`](../../deploy/auth0/auth0-account-id-action.cjs) as a separate Auth0 post-login Action in the Login flow, without replacing the existing MFA and verified-email Action. It copies only `event.user.app_metadata.user_account_id` into the `https://devices.example/user_account_id` access-token claim. Deploy and test the Action for both login and refresh-token exchange; machine tokens do not receive this user claim. The Accounts Management API client needs `read:users` and `update:users`.
- Invitation creation, identity linking and first-admin bootstrap provision the local UUID in Auth0 application metadata. Sign-in sync checks the authoritative linked account and repairs missing or incorrect metadata. When metadata was repaired or the validated access token lacks the matching claim, the gateway refreshes and submits the new token to Accounts for validation before creating the session; a failed refresh or a missing, wrong or ambiguous claim rejects sign-in. This identity-sync prerequisite does not itself enforce building membership; the implemented building authorization is described below.
- For unsafe methods (`POST`, `PUT`, `PATCH`, `DELETE`) the gateway requires a custom request header (for example `X-CSRF: 1`) in addition to the SameSite cookie, rejecting requests without it with `403`.
- Sign-out clears the local session and calls Auth0's logout endpoint. Session idle and absolute lifetimes are configured in the gateway and documented.
- The `returnUrl` must be a local path; absolute or protocol-relative URLs are rejected to prevent open redirects.

## Accounts service

| Method and path | Permission | Behavior |
|---|---|---|
| `POST /api/accounts/sync` | Authenticated user | Called by the gateway after sign-in. Finds the identity by `(issuer, subject)`, updates profile claims and `last_login_at`, repairs account ID metadata, and returns the user, subject and whether token refresh is required. Returns `403` when no invited identity exists, the user is disabled, or a privileged token lacks the MFA marker; provider failure returns `502`. |
| `GET /api/accounts/me` | Authenticated user | Returns `userId`, `name`, `email`, `emailVerified`, `status` and the permissions from the token. |
| `GET /api/accounts/users` and `/api/accounts/users/{userId}` | `accounts:admin` + MFA | Paginated user list (bounded to 100 rows) and user detail. |
| `POST /api/accounts/users/invitations` | `accounts:admin` + MFA | Invites a user by email; see [invitations](#invitations). Returns `201 Created` with the account identifier, email and invited status. |
| `POST /internal/accounts/invitations` | Machine token + `accounts:invite` | Accepts `{"email":"..."}` and returns `204` after creating/resuming an invitation or leaving an existing complete, active or disabled account unchanged. Invalid email returns `400`; provider failures return `502` for retry. Not browser-routed. |
| `POST /api/accounts/users/{userId}/disable` and `/enable` | `accounts:admin` + MFA | Changes local status; disabling queues Auth0 blocking, refresh-token revocation and server-side session revocation; see [disabling users](#disabling-users). |

- Invitations record the identity at creation time, so sign-in never links accounts by matching email addresses. Linking an additional identity to an existing user is a future, explicitly verified action.
- An active, signed-in user without the required permission receives `403`; a user who is disabled or missing locally is rejected at the gateway even if Auth0 authenticated them.
- The Management API client secret and the gateway client secret are configured through the private development environment and are never logged or committed.
- Role assignment remains in Auth0 for this phase; an admin UI for roles is not included.

### Invitations

1. The accounts service stores the `user_account` with status `invited` before calling Auth0, so a failure cannot leave an Auth0 user with no local record.
2. It creates the Auth0 database-connection user through the Management API and stores the `user_identity` using the issuer and the returned Auth0 `user_id` as the subject.
3. It calls Auth0 Authentication API `POST /dbconnections/change_password`, which sends the invitee a password-set email through the configured Auth0 email provider. The API does not create a Management API password-change ticket (which only returns a URL and does not itself send email); no ticket URL is returned to the browser or logged.
4. If any step fails, the invitation is left in `invited` with no identity or with an unsent email, and the endpoint returns an error. Retrying the same email resumes from the failed step. An existing linked identity is reused; an unlinked Auth0 database user found by email is reused only when its trusted `app_metadata.user_account_id` matches the local account. Other provider identities are never linked by email alone and require operator investigation.
5. An invited user becomes `active` on first successful sync. Tests cover each failure point and the retry path.
6. Disabling an incomplete invitation is rejected with `409` problem type `urn:devices:problem:incomplete-invitation`; retry the same email first. Invitation provisioning and disable/enable operations for the same account are serialized. Previously stranded disabled accounts without a linked identity require manual operator investigation; do not link an identity by email or clear revocation records without verifying the provider and security consequences.

### Disabling users

Disabling fails closed:

1. In one transaction, the accounts service sets status to `disabled` and inserts an `accounts.session_revocation` row for the user. From this point `/sync` rejects the user.
2. It blocks the user in Auth0 and revokes their Auth0 refresh tokens.
3. A background worker calls the gateway's internal revocation endpoint for each pending `session_revocation` row, retrying with backoff until it succeeds, then marks the row completed. Failures are logged and visible in the accounts service's health status.
4. As a backstop, the gateway re-checks account status through the accounts service when it refreshes a token and at least every 60 seconds for each active session, caching the result for no longer than that. If the status check fails, the gateway refuses the request rather than forwarding it.

Gateway access normally ends immediately, and within 60 seconds even if revocation fails. Existing access tokens stay valid until they expire, so direct calls to an API on the internal network remain possible for at most the access-token lifetime; this residual window is documented and tested. Tests cover revocation failure, retry and the status-check backstop.

Re-enabling while revocation is pending returns `503` problem type `urn:devices:problem:session-revocation-pending`. Other `503` responses do not establish the account's status; clients must reload it rather than assert revocation is pending.

### First administrator

With invite-only access, no one can invite the first user through the API. A one-time bootstrap command in the accounts service (for example `dotnet run --project src/accounts/api -- bootstrap-admin --auth0-user-id <id>`) takes an existing Auth0 user, creates the matching active `user_account` and `user_identity`, and assigns the `accounts:admin` role through the Management API. It refuses to run when an active administrator already exists. A fresh building catalog starts empty; the first user with `buildings:create` creates a building and becomes its owner in the same transaction. The administrator role does not itself grant `buildings:create`, so an operator must grant that permission to an authorized creator in Auth0. The command and the manual Auth0 tenant setup it depends on are documented in the development environment guide.

## Data and database

The `accounts` schema follows the [database rules](../../.github/instructions/database.instructions.md) and the existing [control schema](../../database/control/001_initial.sql) pattern. Scripts and an entity relationship diagram go in `database/accounts/`. Table names are singular like the existing schemas; `user` is a reserved word in PostgreSQL, so the users table is `user_account`.

```mermaid
---
config:
  theme: base
  themeVariables:
    darkMode: true
    primaryColor: '#1E293B'
    primaryTextColor: '#F8FAFC'
    primaryBorderColor: '#60A5FA'
    lineColor: '#60A5FA'
    textColor: '#F8FAFC'
---
erDiagram
  user_account ||--o{ user_identity : "signs in with"
  user_account {
    uuid id PK "UUIDv7, exposed as userId"
    text name
    text email "unique, case-insensitive"
    boolean email_verified
    text status "invited | active | disabled"
    timestamptz last_login_at "nullable"
    timestamptz created_at
    timestamptz updated_at
  }
  user_identity {
    uuid id PK "UUIDv7"
    uuid user_account_id FK
    text issuer "token iss"
    text subject "token sub"
    timestamptz last_login_at "nullable"
    timestamptz created_at
    timestamptz updated_at
  }
```

- `user_account`: `id`, `name`, `email`, `email_verified`, `status`, `created_at` and `updated_at` are `NOT NULL`; only `last_login_at` is nullable. `name` and `email` must be non-blank (`CHECK (btrim(...) <> '')`), `email_verified` defaults to `false`, and `status` defaults to `invited` with `CHECK (status IN ('invited', 'active', 'disabled'))`. `email` has a unique index on `lower(email)`.
- `user_identity`: `id`, `user_account_id`, `issuer`, `subject`, `created_at` and `updated_at` are `NOT NULL`; only `last_login_at` is nullable. `issuer` and `subject` must be non-blank. `UNIQUE (issuer, subject)` is the OpenID Connect identity key, so another provider can be added without schema changes. `user_account_id` references `user_account(id)` and is indexed.
- Tests cover each `NOT NULL`, blank-value, status and uniqueness constraint, as well as case-insensitive email uniqueness.
- `session_revocation`: `id`, `user_account_id` (references `user_account(id)`, indexed), `status` (`pending` or `completed`, with a `CHECK` constraint), `attempt_count`, `last_error` (nullable, with no secrets), `completed_at` (nullable), plus the standard timestamps. Only `last_error` and `completed_at` are nullable.
- The `accounts` schema stores no passwords, tokens or Auth0 secrets. Permissions are not stored; they come from the access token.
- `accounts_app` receives only runtime permissions on `accounts` and no access to `control`, `telemetry`, or `gateway`; tests verify that it cannot update or delete audit rows. Migration roles are separate. A bounded `SECURITY DEFINER` retention function is the sole application-accessible deletion path for audit rows.

#### Conventions for every new table

These apply to every table this specification adds, in the `accounts`, `gateway` and `control` schemas:

- `id uuid PRIMARY KEY DEFAULT uuidv7()`, with external or protocol identifiers in separate columns that have their own uniqueness constraints.
- `created_at` and `updated_at` as `timestamptz NOT NULL DEFAULT clock_timestamp()`, with a `BEFORE UPDATE` trigger using the schema's `set_updated_at()` function.
- Each new schema (`accounts`, `gateway`) has its own `schema_version` singleton table and versioned scripts in `database/<schema>/`, and fails visibly at startup on an incompatible schema, matching `control` and `telemetry`. The building-access phases use a fresh current `control` schema; no automatic upgrade of phase-6 development data is provided.
- Tests verify UUIDv7 keys, the timestamp defaults, the update triggers and each constraint against an isolated PostgreSQL database.

### Gateway session store

- A `gateway` schema owned by the gateway through a `gateway_app` role holds one `session_ticket` row per signed-in session: `id` (UUIDv7), `session_key` (opaque, unique; the value referenced by the cookie), `user_account_id` (no foreign key, because it refers to another schema; used to end a user's sessions), `ticket` (`bytea`, the serialized ticket encrypted with ASP.NET Core Data Protection before storage), `expires_at`, `created_at` and `updated_at`. All columns are `NOT NULL`.
- Tokens are never stored in plaintext. Expired rows are deleted by a bounded background cleanup in the gateway. Sign-out deletes the row.
- `gateway_app` has no access to the other schemas, and `accounts_app` has no access to `gateway`. To end a disabled user's sessions, the accounts service calls an internal gateway endpoint, authorized with an M2M token holding a dedicated `sessions:revoke` permission, rather than touching the `gateway` schema.

### Audit records

Each service records audit events in its own schema, so no service writes another service's data:

| Table | Events |
|---|---|
| `accounts.audit_event` | Sign-in sync (success and rejection), invitation, disabling, enabling and first-administrator bootstrap. |
| `control.audit_event` | Simulator mutations (sensor, fault and scenario changes), editor save, retry and cleanup actions, and, in the building access phases, building creation, membership changes and invitation events. |

- Columns: `id` (UUIDv7), `occurred_at`, `actor_user_id` (nullable; null for M2M callers), `actor_subject`, `action`, `target_type`, `target_id`, `outcome`, `correlation_id`, `created_at` and `updated_at`. All columns except `actor_user_id` and `target_id` are `NOT NULL`.
- No tokens, passwords, request bodies or email addresses are recorded; the actor is identified by user ID and token subject.
- Audit rows for persisted changes (account changes, editor saves, membership and invitation changes) are written in the same transaction as the change, so they are never lost or recorded without the change.
- In-memory simulator mutations (sensor, fault and scenario changes) must not delay the HTTP response, matching the rule that MQTT publication does not block mutations. Their events go into a bounded in-process queue drained by a background writer. Delivery is best-effort, and this is documented:
  - Failed writes are retried a bounded number of times, then dropped and logged.
  - If the queue is full, new events are dropped rather than blocking the request.
  - On shutdown the writer drains the queue for a bounded time.
  - Dropped events are counted, and the count is reported in Building Control's status so audit gaps are visible.
  - Tests cover queue overflow, write failure and shutdown draining.
- Rows older than 90 days are deleted by a bounded background cleanup. Audit records are append-only for the runtime role: it can insert and read, but not update or delete, except by invoking the migration-owner function for retention.
- Reading audit records through the API or UI is not part of this phase.

## API authorization

Each API registers ASP.NET Core JWT bearer authentication through `Devices.Security`; no custom token-parsing middleware is written.

- `Authority` is the Auth0 tenant domain and `Audience` is the single shared API identifier used by all APIs. Signing keys come from the tenant's JWKS endpoint; issuer, audience, lifetime and signature are validated. The BFF holds one access token per session and forwards it to whichever API a request targets; each API enforces its own permissions.
- A fallback authorization policy requires an authenticated user, so a new endpoint is protected unless it is explicitly marked anonymous. Only liveness/readiness health endpoints are anonymous, and they return no building or user data.
- Missing or invalid tokens return `401`; a valid token without the required permission returns `403`. Both use problem details and never echo the token.
- APIs are reachable only on the internal Compose network and still validate the token themselves; the gateway is not the only check.

The following table describes the earlier system-wide permission phase; building-scoped authorization supersedes its Building Control and user Instrumentation rows. See [building roles](#building-roles) for current behavior.

| API | Endpoints | Permission |
|---|---|---|
| Building Control | `GET` controllers, controller snapshot, building view, design status, status, capabilities | `simulator:read` |
| Building Control | `POST`/`DELETE` sensor, fault and scenario endpoints | `simulator:mutate` |
| Building Control | `/building-editor` and its `save`, `retry`, `retry-cleanup` and `default-design` endpoints | `building:edit` + MFA |
| Instrumentation | `GET` telemetry, events and status | `telemetry:read` |
| Accounts | See [accounts service](#accounts-service) | As listed |
| Gateway (internal only, not routed to browsers) | `DELETE /internal/sessions/users/{userId}` | `sessions:revoke` |

The earlier unscoped `GET /api/capabilities` permission-based model was superseded by `GET /api/buildings/{buildingId}/capabilities`. Its current `mutationsAllowed` and `editorAllowed` values derive from the caller's building role; `editorAllowed` does not require MFA. `editorMfaRequired` reports missing proof for editor mutations, and `ownerAllowed` requires the owner role plus verified MFA. Protected endpoints independently enforce access.

Phase 3 removes the former local access policies and their configuration keys. MFA is required for `building:edit` as well as `accounts:admin`; tests verify anonymous and under-privileged requests are denied, permission-bearing tokens without MFA are denied for editor actions, and editor and simulator-mutation capabilities remain independent.

## Service-to-service access

- Instrumentation polls the Building Control API using an Auth0 M2M client with the client-credentials grant. Its token uses the shared audience but carries only `simulator:read`, so it is rejected by every other permission-protected endpoint.
- The accounts service uses a separate M2M client holding only `sessions:revoke` to end gateway sessions when a user is disabled.
- In the building access phases, Building Control uses its own M2M client holding only `accounts:invite`, used solely by its [invitation provisioning worker](#building-invitations). No other client is granted `accounts:invite`, and tests verify that the Instrumentation and accounts clients, and user tokens, are rejected by the internal invitation endpoint.
- The poller caches the token and refreshes it before expiry; acquisition failures are logged without secrets and reported in Instrumentation's transport status, following the existing HTTP failure behavior.
- The current Compose poll uses bearer authentication over plain HTTP on the private development network. This is not encrypted production transport; production deployments must use HTTPS/TLS for this hop, with mTLS recommended where mutual service authentication is needed.
- The M2M client ID and secret are development secrets, provisioned like the existing database and MQTT credentials.

## MQTT transport security

- Mosquitto keeps its existing per-application credentials and topic access control lists, and adds a TLS listener. The plaintext listener is disabled.
- The development setup generates a local certificate authority and broker certificate; they are not committed. Both APIs trust that CA explicitly through configuration and validate the broker hostname rather than disabling certificate validation.
- Connection failures caused by TLS are surfaced in each application's existing MQTT status, and the HTTP fallback behavior is unchanged.

## Sites and dashboard

- **Shell site:** a signed-out page with a sign-in action and a signed-in, membership-filtered building dashboard. Building Control and Instrumentation links are shown for the selected building according to the user's role.
- **Shared header:** the signed-in user's name and a sign-out action in all three sites, from a small shared frontend module.
- Administrators with `accounts:admin` can open Users under `/people?section=users` or use the existing `/users` route, invite by name and email, page through accounts, and confirm disable or enable actions. The Accounts API remains authoritative and additionally requires MFA; the UI offers MFA sign-in when administration is forbidden. A successful disable queues asynchronous revocation, and a pending revocation can prevent re-enabling.
- **Building dashboard (phases 7-8, implemented):** show the authorized, searchable building list with automatically loaded CesiumJS map imagery. Selecting a building from the list exposes its Building Control and Instrumentation links; activating a marker opens Instrumentation directly. Search filters entries and markers, and clears a selection that no longer matches. The map is not required for navigation or actions, and buildings without locations remain in the list. A visible notice explains what the tile provider may receive; link-styled map privacy and list-only/reload buttons appear beside the single provider-attribution link in the map footer while imagery is visible. With map configuration loaded, the attribution is hidden in list-only, map-error and mobile-collapsed states while controls remain available. The [dashboard UX concepts](../ux/building-dashboard/ux.md) are static illustrations, not screenshots.
- **Building actions:** callers with `buildings:create` can add buildings with an optional coordinate pair. Editors and owners can open the existing design editor or edit the building name and coordinates separately without an MFA prompt. People and access presents self-leave to every member and member-management and invitation controls to owners; invitation responses require a verified matching email. The API remains authoritative and requires MFA for protected saves and owner mutations, followed by an explicit user retry when proof is missing.
- Each site calls `/api/accounts/me` on load and distinguishes loading, signed-out, forbidden, error and ready states. Building Control hides or disables controls the user lacks permission for, but the API remains the authority.
- New text, including accessibility labels and error messages, goes in the appropriate English localization resources. See the [shell UX guide](../ux/shell/ux.md) and [shared design language](../ux/design-language.md).
- These are separately built sites composed at runtime by the shell; Module Federation and similar frameworks are not used. The [SPA shell and microsite integration](microsite-spa-spec.md) describes the composition without merging the sites or APIs.

## Building access (phases 7-8)

Phase 6 introduced multi-building support with system-wide permissions. Phases 7 and 8 implement building membership, invitations and role-based authorization; the current dashboard uses the authorized building list and role-aware controls.

### Multi-building prerequisite

Per-building membership depends on the [multi-building prerequisite](multi-building-dashboard-spec.md#multi-building-prerequisite), including per-building routes, runtime state and telemetry. The companion specification also documents the implemented dashboard and map.

### Building roles

| Role | Can do | Replaces the system-wide permission |
|---|---|---|
| `viewer` | View the building, its controllers and its telemetry | `simulator:read`, `telemetry:read` |
| `operator` | Viewer, plus presence, fault and scenario changes | `simulator:mutate` |
| `editor` | Operator, plus the building editor | `building:edit` |
| `owner` | Editor, plus manage members and invitations | — |

- Roles are ordered: each includes everything the role above it in the table can do.
- Roles are stored locally and checked on every request, not issued in the JWT. A role change or removal takes effect on the next Building Control request, and within 30 seconds in Instrumentation (see [building authorization in the APIs](#building-authorization-in-the-apis)).
- Memberships are keyed by the local `user_account.id`. The accounts service writes that ID to the Auth0 user's `app_metadata` when it creates or links the account, which only the Management API can change, and the Auth0 post-login Action issues it as a namespaced `user_account_id` access-token claim. The APIs take the caller's account ID only from this claim in a validated token, never from request data, and return `403` to user tokens without it. The bootstrap and invitation flows set it before the first sign-in. If sync finds it missing or wrong, sync repairs `app_metadata` and the gateway uses the refresh token to obtain a new access token, which carries the claim, before establishing the session; if that refresh fails or the claim is still absent, sign-in fails with an error rather than creating a session.
- Machine tokens carry no `user_account_id`. The building authorization handler permits the Instrumentation client only on explicitly enumerated building-scoped snapshot polling reads requiring the machine-only `simulator:read` permission, for any building, plus the separate [ID-only discovery endpoint](multi-building-dashboard-spec.md#multi-building-prerequisite). The multi-building detailed design must enumerate the snapshot endpoints; deny machine access to all others by default. Such tokens cannot reach the user building list, mutation, editor, membership, invitation or `access` endpoints; tests verify this.
- Once this phase is delivered, `simulator:read`, `simulator:mutate`, `telemetry:read` and `building:edit` are no longer granted to users. System-wide permissions remain for `accounts:admin`, `buildings:create` and machine clients. Instrumentation's M2M client keeps the machine-only `simulator:read` across all buildings.
- `/api/capabilities` becomes specific to each building and reports what the caller's role allows.
- Creating a building requires `buildings:create`; opening the details form or design editor requires at least `editor` but does not require MFA. Saving details, saving a design, retrying activation or cleanup, reconciling an uncertain mutation, and owner actions require verified MFA. The server checks authorization on every request; hidden or disabled UI controls are not an authorization boundary.
- Building editor mutations and owner actions require verified MFA in the validated access token: `amr` containing `mfa`, or exactly one `https://devices.example/mfa_authenticated` claim with value `true`. `https://devices.example/mfa_required` alone is not proof for these building-scoped actions. The editor's role-authorized GET reads do not require MFA. The separate system-wide permission policy still accepts its existing required marker; do not conflate the two policies. Auth0 cannot see local roles, so building access uses step-up authentication:
  1. The dashboard checks building-specific role capabilities. An editor or owner can open and edit details locally, and an editor or owner can open the design editor, without an MFA prompt. The editor snapshot GET is read-only and does not reconcile a pending save.
  2. On an explicit protected action such as Save, the UI can start verification based on its capability check before sending a mutation. The API independently checks the access token and returns `403` with problem type `urn:devices:problem:mfa-required` when proof is missing; no mutation is performed.
  3. The UI opens the Auth0-hosted verification flow from the user's action. The same-account draft remains on the original page and is not persisted across reloads. No failed mutation is replayed.
  4. The gateway requests multi-factor `acr_values`. The post-login Action reuses a completed MFA method when available or enforces MFA for step-up and configured privileged roles; cancellation yields no refreshed session proof.
  5. When verification succeeds, the gateway refreshes the same account/session proof and the UI returns to the draft. The user must explicitly retry Save. A changed or lost role is reported and the API remains authoritative.

```mermaid
flowchart TD
  Open["Open details or design editor"] --> Check["Check building role"]
  Check -->|editor or owner| Draft["Show fields or load read-only design snapshot"]
  Check -->|role missing or lookup failed| Deny["Report unavailable access"]
  Draft --> Save["User explicitly saves or mutates"]
  Save -->|valid MFA proof| Apply["API authorizes mutation"]
  Save -->|missing MFA proof| Verify["Open hosted verification"]
  Verify -->|completed: retain draft| Retry["User explicitly retries"]
  Retry --> Save
  Verify -->|cancelled or failed| Draft
  Apply --> Done["Show mutation result"]
  classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
```

### Building membership data

Owned by Building Control in the `control` schema, which already owns buildings. The accounts service needs no knowledge of buildings.

```mermaid
---
config:
  theme: base
  themeVariables:
    darkMode: true
    primaryColor: '#1E293B'
    primaryTextColor: '#F8FAFC'
    primaryBorderColor: '#60A5FA'
    lineColor: '#60A5FA'
    textColor: '#F8FAFC'
---
erDiagram
  building ||--o{ building_member : "has"
  building ||--o{ building_invitation : "has"
  building_member {
    uuid id PK "UUIDv7"
    uuid building_id FK
    uuid user_account_id "accounts user, no FK"
    text role "viewer | operator | editor | owner"
    timestamptz created_at
    timestamptz updated_at
  }
  building_invitation {
    uuid id PK "UUIDv7"
    uuid building_id FK
    text email "normalized"
    text role "viewer | operator | editor | owner"
    uuid invited_by_user_id
    text status "pending | accepted | declined | revoked | expired"
    timestamptz expires_at
    uuid accepted_by_user_id "nullable"
    timestamptz created_at
    timestamptz updated_at
  }
```

- `building_member` has `UNIQUE (building_id, user_account_id)` and an index on `user_account_id` for listing a user's buildings. `user_account_id` has no foreign key because it refers to the `accounts` schema. A disabled user is already rejected on every request, so their memberships are not removed.
- Every building must have at least one owner. Removing or demoting an owner runs in a transaction that locks the building row and refuses the change if no owner would remain. A deferred constraint trigger enforces the same rule as a backstop.
- `building_invitation` allows only one pending invitation for each building and normalized email (a partial unique index where `status = 'pending'`). An index on `(lower(email), status)` supports finding a user's pending invitations. Expiry is 7 days, checked when an invitation is read, and a bounded background job marks invitations `expired`.
- Only `accepted_by_user_id` is nullable. Role and status use `CHECK` constraints, and email must be non-blank.
- `account_provisioning_request` is the invitation outbox: `building_invitation_id` (references `building_invitation(id)`), `status` (`pending` or `completed`), `attempt_count`, and nullable `last_error` and `completed_at`, plus the standard timestamps. It stores no tokens or secrets.
- Membership and invitation changes are recorded in `control.audit_event` in the same transaction.

### Building invitations

```mermaid
---
config:
  theme: base
  themeVariables:
    darkMode: true
    primaryColor: '#1E293B'
    primaryTextColor: '#F8FAFC'
    primaryBorderColor: '#60A5FA'
    lineColor: '#60A5FA'
    textColor: '#F8FAFC'
    edgeLabelBackground: '#1E293B'
---
stateDiagram-v2
  [*] --> pending: owner invites email with role
  pending --> accepted: invitee with matching verified email accepts
  pending --> declined: invitee with matching verified email declines
  pending --> revoked: owner revokes
  pending --> expired: 7 days elapse
  accepted --> [*]
  declined --> [*]
  revoked --> [*]
  expired --> [*]
```

1. **Who can invite.** Only a building's owners. They can grant any role up to and including owner.
2. **Same response regardless.** `POST /api/building-control/buildings/{buildingId}/invitations` with an email and role always returns the same `202 Accepted` response, whether or not the email belongs to an existing account. The request only validates input, applies rate limits and writes the invitation and a provisioning outbox row in one transaction, so its response content and timing do not depend on whether an account exists.
3. **Invitees without an account.** A Building Control background worker processes the outbox (`control.account_provisioning_request`, following the [table conventions](#conventions-for-every-new-table), with retries and no secrets in its error column). It calls an internal accounts endpoint, `POST /internal/accounts/invitations`, using Building Control's [dedicated M2M client](#service-to-service-access) with the machine-only `accounts:invite` permission. That endpoint is idempotent by email. For no account, it runs the existing [account invitation](#invitations) flow, including the Auth0 password-set email. For an `invited` account whose invitation is incomplete, it resumes from the failed step, as an administrator retry would. For a complete invitation or an `active` or `disabled` account, it changes nothing and reports success to the worker. Before each attempt, the worker reloads the building invitation and marks the request `completed` without calling the accounts service if the invitation is no longer pending or has expired. The owner sees no difference in any of these cases. Owners can therefore cause accounts to be created, but every account is still created only through an invitation.
4. **Rate limits.** At most 20 pending invitations for each building, and 50 new invitations for each owner per day. Requests over the limit return `429`.
5. **Responding.** No invitation link or token is emailed in this phase. When the invitee signs in, a user-scoped invitation endpoint lists pending invitations whose email matches their **verified** email, and the dashboard offers accept or decline. These endpoints are an explicit exception to building membership authorization: they require a validated user identity and matching verified email, not existing membership, and never accept machine tokens. Either operation rechecks the verified matching email and that the invitation is pending and unexpired, returning `404` when the invitation is unavailable to that user. Serialize competing responses and owner revocation. Acceptance creates the membership and sets `accepted` in the same transaction; decline sets `declined` without creating membership. Both changes are audited transactionally. The verified email reaches Building Control as namespaced access-token claims added by an Auth0 post-login Action. Emailed notification links are a [deferred item](#deferred-items).
6. **Managing.** Owners can list members and pending invitations, change roles, remove members and revoke invitations. Members can leave a building, unless they are its last owner.

### Building authorization in the APIs

- A shared authorization handler in `Devices.Security` reads `buildingId` from the route and resolves the caller's role.
  - Building Control reads the role from `control.building_member`.
  - Instrumentation cannot read the `control` schema. It asks Building Control through `GET /api/building-control/buildings/{buildingId}/access`, passing on the caller's token, and caches the answer for at most 30 seconds. The cache key is the caller's `user_account_id` claim and the building ID, so one user's answer is never reused for another; negative answers are cached the same way. A role change or removal therefore reaches Instrumentation within 30 seconds; this delay is documented and tested.
- Except for the user-scoped invitation endpoints and the explicitly permitted machine reads above, a request for a building the caller is not a member of returns `404`, not `403`, so the response does not reveal whether the building exists. A member without the required role receives `403`.
- `GET /api/building-control/buildings` requires a validated user `user_account_id`, rejects machine tokens, and lists only the caller's buildings with their role. The [dashboard specification](multi-building-dashboard-spec.md#building-dashboard-and-map) defines its location data and presentation.

### Building dashboard and map

The implemented dashboard lists only the signed-in user's authorized buildings, supports local name search and selection from either the list or map, and keeps map markers synchronized with the visible search results. The list retains buildings without coordinates and all building actions remain available without imagery. **Add building** is permission-gated; editor/owner users can open populated building-detail fields and open the design editor directly without an MFA prompt. Membership and invitation UI follows the selected building and role and is opened explicitly. Details responses include a positive decimal-string `detailsRevision`; a details update must submit the revision it was based on, and a stale update returns `409` (`urn:devices:problem:building-details-conflict`). After an uncertain save or conflict, the user explicitly checks details, fencing the attempted revision before the current values are returned for review. Updates are never replayed automatically. When a protected details save or check is denied for missing MFA, hosted verification retains the draft and the user explicitly retries.

The map uses configured CesiumJS imagery and loads tiles automatically. A visible notice identifies the provider and explains disclosure of the IP address and approximate viewed area; expandable details cover browser information, referrer and access time. Building names, IDs and exact marker coordinates are not sent to the provider. The notice can be dismissed and reopened; the browser stores the preference in localStorage. Link-styled map privacy and list-only/reload buttons appear beside the provider's single attribution link in the map footer while imagery is loading or active; with map configuration loaded, the link is hidden in list-only, map-error and mobile-collapsed states while controls remain available. Storage failures leave the notice visible and show an error. Users can switch to list-only and reload imagery; queued tile requests may still start or finish after switching. Provider-specific privacy information is linked where configured. Map/configuration failures provide retry. See the [multi-building and dashboard specification](multi-building-dashboard-spec.md#building-dashboard-and-map) for location, privacy and validation details.

## Local development and testing

- Compose includes the gateway, Accounts API, both split APIs and three site assets. NGINX remains the only host-published web entry point and is bound to loopback. The shell dashboard and account-management UI use the existing Accounts API.
- Interactive sign-in requires a configured Auth0 development tenant and the one-time Auth0 user bootstrap in the [development environment guide](../technical/development-environment.md#auth0-setup-and-first-administrator). Tenant values and secrets are configured only through `.env`; the post-login Action enforces MFA for configured privileged roles and the gateway's step-up `acr_values`, and issues the authenticated marker as described in that guide. Existing tenant Actions require a manual update and deployment; repository changes do not update a tenant.
- Production-bundle browser checks with synthetic account, API and hosted-verification responses exercised desktop and narrow-mobile layouts and real public OpenStreetMap imagery; see [dashboard validation](multi-building-dashboard-spec.md#validation-and-acceptance). The operator separately confirmed live MFA, but a later live sign-in had an unresolved final session-completion failure. Authenticated end-to-end flows and provider operational behavior remain to be verified.
- There is no sign-in bypass. Automated tests and CI smoke tests do not call Auth0. CI uses the isolated test OpenID Connect issuer and the same production code paths; the issuer is available only through the test Compose overlay, not the default configuration.
- Accounts and Gateway persistence tests require four connection strings to a disposable PostgreSQL 18 database prefixed `devices_accounts_test_`: runtime `accounts_app`/`gateway_app` and migration `accounts_migrator`/`gateway_migrator`. Never point them at a development or user database.
- Focused phase-2 tests exercise the authorization fallback and MFA gate, issuer/subject synchronization and invitation activation, disable/outbox behavior, audit append-only grants and privileged retention, encrypted server-side ticket storage, expiry/revocation, CSRF and redirect validation. CI additionally bootstraps the fake admin and completes an OIDC/PKCE sign-in through the gateway before testing authenticated routes.
- Building access phases add tests for each role against each building endpoint, `404` for non-members and `403` for insufficient roles, the last-owner rule under concurrent changes, invitation expiry, revocation, rate limits, matching verified email on acceptance, identical responses for existing and unknown emails, provisioning retries, skipping revoked or expired invitations, resuming incomplete account invitations, `accounts:invite` rejection for other clients, membership checks using only the `user_account_id` claim, the claim repair refresh at sign-in, machine tokens limited to building reads, MFA step-up, and the Instrumentation access cache being scoped to user and building and expiring within 30 seconds.
- Tests cover verified-email acceptance and decline by non-members, including rejection of expired, revoked or mismatched invitations, denial of machine tokens, concurrent responses and revocation, and no membership on decline. [Dashboard validation](multi-building-dashboard-spec.md#validation-and-acceptance) covers location and map behavior.

## Acceptance criteria

1. Signing in through Auth0 from `http://localhost:5080/` returns to the permission-aware application dashboard; sign-out clears the local session and redirects through Auth0.
2. An uninvited or disabled user cannot sign in, and every site request through the gateway is refused within 60 seconds of the user being disabled, even if the session revocation call fails. A direct call to an API on the internal network with an access token issued before disabling can succeed only until that token expires, within the documented access-token lifetime.
3. Every API endpoint, except anonymous health endpoints, returns `401` without a valid JWT and `403` without the mapped permission. No browser-visible response, cookie or log contains an access or refresh token.
4. Building Control controls, scenarios and the editor work for users with the corresponding permission, through the gateway, with existing state and revision behavior preserved. Editor access does not require `simulator:mutate`.
5. Instrumentation receives revisioned controller snapshots by authenticated HTTP polling and per-controller telemetry by MQTT over TLS; the plaintext MQTT listener is unavailable.
6. The `accounts` and `gateway` schemas initialize from versioned scripts; runtime roles cannot access other schemas without explicit grants, and `accounts_app` cannot update or delete audit rows directly.
7. The removed local access policies and configuration keys are absent from code, configuration and documentation, with replacement tests in place.
8. A user sees and can act on only the buildings they are a member of, within their role. Role changes apply to the next Building Control request and within 30 seconds in Instrumentation; protected editor mutations and owner actions require MFA step-up; every building keeps at least one owner; and an owner can invite an email address, which the invitee accepts from the dashboard after signing in with that verified email. The implemented dashboard provides the authorized list and optional map, supports both site links, and remains usable without imagery; buildings without coordinates remain visible in the list. Live authenticated end-to-end and provider operational validation remain open.
9. Solution build and tests, frontend checks, Compose smoke tests, and code, security and UX reviews pass, with exact commands and results recorded.

## Delivery sequence

The steps below describe implementation milestones. The current delivery groups accounts, building access, invitations, dashboard/map implementation, source reorganization and Docker cleanup. The implementation is in place; authenticated end-to-end flows, provider operations and the remaining acceptance and review evidence still require validation. See [dashboard validation](multi-building-dashboard-spec.md#validation-and-acceptance) for the scope of existing browser evidence.

1. **Service split, no authentication (implemented).** Split both applications into API and site, add the gateway with YARP routing and path prefixes, update Compose, NGINX, the Dockerfile and the solution, and retire port `5081`. The development stack uses an internal ingress credential between NGINX and the gateway.
2. **Accounts service and sign-in (implemented).** Add `Devices.Security` with JWT validation, isolated `accounts`/`gateway` schemas and migration roles, a fallback-protected Accounts API, Auth0 BFF sign-in/sign-out, encrypted server-side tickets and revocation, CSRF, open-redirect protection, MFA, invite-only identity sync, invitations, disable/enable, first-administrator bootstrap and append-only `accounts.audit_event`.
3. **API authorization (implemented).** Apply `Devices.Security` and permission policies to Building Control and Instrumentation, derive independent simulator and editor capabilities from permissions, add an Instrumentation M2M client and authenticated polling, add the append-only `control.audit_event` with bounded 90-day retention and visible queue-drop status, and remove obsolete local policies/configuration.
4. **Shell site and administration UI (implemented).** Add the dashboard, shared header, permission-aware UI states and the user invitation and management screens.
5. **MQTT TLS (implemented).** Add certificate provisioning, the TLS listener and client configuration.
6. **Multiple buildings (implemented).** Deliver the [multi-building prerequisite](#multi-building-prerequisite) with `buildings:create`, a bounded per-building runtime, building-specific routes, telemetry and MQTT topics, and the initial simple shell selector.
7. **Building roles and membership (implemented).** Add `control.building_member`, the building authorization handler, building-specific `/api/capabilities`, MFA step-up for editor and owner actions, authorized list and map dashboard, optional locations, and role-aware building actions. Start with an empty building catalog; creation assigns the creator as owner transactionally. Stop granting the building-related system-wide permissions to users.
8. **Building invitations (implemented).** Add `control.building_invitation`, `control.account_provisioning_request` and its worker, the owner invitation and member management endpoints and UI, Building Control's `accounts:invite` M2M client and the internal accounts endpoint, rate limits, and acceptance from the dashboard.

Update the affected technical guides, UX guides, [plan](plan.md), [documentation index](../README.md) and changelog in the same pull request as each behavior change.

## Deferred items

All earlier open decisions are recorded in [agreed decisions](#agreed-decisions). The following are deliberately out of this phase:

- **Emailed building invitation links:** invitees currently find pending invitations on the dashboard after signing in. Sending a notification email with an invitation link would need an email provider and single-use, hashed invitation tokens.
- **Organizations:** grouping buildings under organizations with organization-level administration.
- **Audit record access:** an API or UI for reading audit records.
- **Multi-tenancy** and organization-scoped administration, described in the [production proposal](../infrastructure/production-iot-architecture.md#user-accounts-and-sign-in).

## Related documentation

- [Project plan](plan.md) - goals, architecture and remaining work.
- [Multi-building and dashboard specification](multi-building-dashboard-spec.md) - building-scoped runtime, location, map and dashboard behavior.
- [Development environment specification](development-environment-spec.md) and [guide](../technical/development-environment.md) - Compose, NGINX, PostgreSQL and MQTT setup this work extends.
- [Building Control](../technical/building-control.md) and [Building editor specification](building-editor-spec.md) - current endpoints and access rules.
- [Lighting Instrumentation](../technical/building-instrumentation.md) - polling and MQTT behavior affected by service-to-service access and TLS.
- [Production IoT architecture proposal](../infrastructure/production-iot-architecture.md#user-accounts-and-sign-in) - production identity requirements.

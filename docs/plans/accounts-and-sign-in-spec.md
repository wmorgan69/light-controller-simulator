# Accounts, sign-in and service split specification

**Status: proposed, not implemented.** This document records the agreed direction for user accounts, Auth0 sign-in, JWT-protected APIs and splitting the web applications into separate site and API services. Nothing described under [proposed architecture](#proposed-architecture) exists yet; the [current baseline](#current-baseline) describes the system as it is.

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
- [Building access (later phases)](#building-access-later-phases)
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
- A **shell site** that handles sign-in and presents a simple dashboard linking to the two existing sites.
- **TLS** for the existing authenticated MQTT broker.
- In later phases, **multiple buildings** and **per-building access**: each user can belong to several buildings with a role in each, and building owners can invite other users. See [building access](#building-access-later-phases).

Out of scope: production hosting, multi-tenant organizations, physical device integration, translations, and non-English UI. These remain covered by the [production IoT architecture proposal](../infrastructure/production-iot-architecture.md#user-accounts-and-sign-in).

## Current baseline

- [Building Control](../technical/building-control.md) is one ASP.NET Core process: simulator connector, MQTT publisher, building editor, `/api/*` endpoints and the React frontend from `wwwroot/dist`.
- [Lighting Instrumentation](../technical/building-instrumentation.md) is one process: MQTT subscriber, HTTP snapshot poller, `/api/*` read endpoints and its React frontend.
- There are no user accounts or sign-in. Access is controlled by network position rather than identity: [SimulatorAccessPolicy](../../src/Devices.BuildingControl.Web/Security/SimulatorAccessPolicy.cs), [LocalMutationPolicy](../../src/Devices.BuildingControl.Web/Security/LocalMutationPolicy.cs) and [ProxyDevelopmentAccessPolicy](../../src/Devices.BuildingControl.Web/Security/ProxyDevelopmentAccessPolicy.cs) restrict mutations and the editor to loopback, same-origin or trusted-proxy requests, controlled by `Simulator:AllowHttpMutations` and `Simulator:ProxyDevelopment:*`.
- The [development environment](../technical/development-environment.md) runs both applications, PostgreSQL 18, Mosquitto and loopback-bound NGINX with Docker Compose. Browsers use `http://localhost:5080/` (Building Control) and `http://localhost:5081/` (Instrumentation).
- PostgreSQL uses one `devices` database with a schema and login role per application (`control`/`control_app`, `telemetry`/`telemetry_app`), UUIDv7 primary keys and a `set_updated_at()` trigger per schema.
- MQTT already requires per-application credentials with topic access control lists, but traffic is unencrypted.
- Instrumentation polls Building Control's HTTP API anonymously over the internal Compose network.

## Agreed decisions

| # | Decision | Choice |
|---|---|---|
| 1 | Browser token handling | Backend-for-frontend (BFF): a gateway holds tokens server-side; the browser receives only an HttpOnly session cookie. |
| 2 | Roles and permissions | Auth0 role-based access control (RBAC) for system-wide permissions, issued in the access token's `permissions` claim. In the [building access](#building-access-later-phases) phases, roles for individual buildings are stored locally and replace the building-related permissions. |
| 3 | Initial permissions | User permissions: `telemetry:read`, `simulator:read`, `simulator:mutate`, `building:edit`, `accounts:admin`. Machine-only permission: `sessions:revoke`. The building access phases add `buildings:create` and the machine-only `accounts:invite`. |
| 4 | Account access | Invite-only. Self sign-up is disabled; users with `accounts:admin` invite users. |
| 5 | Local orchestration | Keep Docker Compose and NGINX; add the new services to Compose. |
| 6 | Accounts data | A new `accounts` schema and `accounts_app` role in the existing `devices` database. |
| 7 | Existing local access policies | Replaced by JWT permission policies. `Simulator:AllowHttpMutations` and `Simulator:ProxyDevelopment:*` are removed in the same change that introduces the tested replacement. |
| 8 | MQTT | Add TLS to the existing authenticated broker as part of this work. |
| 9 | Instrumentation polling | An Auth0 machine-to-machine (M2M) client using the client-credentials grant, granted only `simulator:read`. |
| 10 | Identity linkage | Sign-in identities are stored separately from users and keyed by the token issuer and subject, so other OpenID Connect providers can be added later. |
| 11 | Browser port | One origin on `http://localhost:5080/`. Port `5081` is retired with no redirect because the environment is not live. |
| 12 | Sign-in without Auth0 | No sign-in bypass in the gateway. Automated tests and CI smoke tests use a local test OpenID Connect issuer configured as the gateway's authority; interactive development uses an Auth0 development tenant. |
| 13 | Auth0 API audiences | One shared audience for all APIs; permissions distinguish what each caller can do. |
| 14 | Multi-factor authentication | Required for users with `accounts:admin` or `building:edit`; optional for others. In the building access phases, editor and owner actions require an MFA-authenticated session; see [building roles](#building-roles). |
| 15 | Audit records | Stored in PostgreSQL for sign-ins, account administration and privileged mutations, with 90-day retention; see [audit records](#audit-records). |
| 16 | Per-building authorization | Delivered in later phases after multi-building support. Four roles for each building: viewer, operator, editor, owner. Owners invite users, including people without accounts, and can grant any role up to owner. Users with `buildings:create` become owner of the buildings they create. Building invitations expire after 7 days. See [building access](#building-access-later-phases). |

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
| `Devices.Security` | Shared JWT bearer and permission policy registration used by all three APIs, so validation is configured identically. |
| Sites | The two existing frontends plus a new shell site, built by Vite as static assets and served by the gateway or a static file host behind it. |

Existing projects are renamed or split rather than duplicated; `Devices.Contracts` and `Devices.Connectors.Simulation` are unchanged in role. [Devices.slnx](../../Devices.slnx), the [Dockerfile](../../Dockerfile), the [Compose files](../../deploy/docker/compose.yaml) and the test projects are updated to match.

### Browser origin and routes

The BFF session cookie requires the sites and APIs to share one browser origin. NGINX publishes a single loopback port (default `5080`) and forwards to the gateway, which routes by path:

| Path | Target |
|---|---|
| `/` | Shell site: sign-in and dashboard |
| `/building-control/` | Building Control site |
| `/instrumentation/` | Instrumentation site |
| `/auth/login`, `/auth/callback`, `/auth/logout` | Gateway sign-in endpoints |
| `/api/accounts/*` | Accounts API |
| `/api/building-control/*` | Building Control API |
| `/api/instrumentation/*` | Instrumentation API |

Both existing frontends currently use root-relative asset and `/api` URLs, so they need a configurable base path and API prefix. Port `5081` and its `DEV_INSTRUMENTATION_PORT` setting are removed from Compose, NGINX and the documentation.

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
  AC-->>G: Active user or 403 not invited / disabled
  G-->>B: Set HttpOnly session cookie, redirect to returnUrl
  B->>G: GET /api/building-control/controllers (cookie + CSRF header)
  G->>API: Forward with Bearer access token
  API-->>B: 200, or 401 / 403 problem details
```

- Use the authorization-code flow with PKCE through Auth0 Universal Login. The services never receive or store passwords; a username/password login endpoint is not provided.
- The gateway's session cookie is `HttpOnly`, `Secure` where TLS is used, `SameSite=Lax`, and encrypted with ASP.NET Core Data Protection. Data Protection keys are persisted to a volume so a gateway restart does not sign everyone out, and are never committed.
- Tokens remain server-side. The cookie contains only an opaque session identifier. The authentication ticket, which includes the access and refresh tokens, is kept in a server-side `ITicketStore` backed by a dedicated `gateway` schema and `gateway_app` role (see [gateway session store](#gateway-session-store)), not in the cookie. Tests verify that the cookie contains no tokens.
- Refresh tokens use Auth0 rotation; the gateway refreshes access tokens before expiry and signs the user out if refresh fails. Access tokens have a short lifetime (proposed 10 minutes or less).
- For unsafe methods (`POST`, `PUT`, `PATCH`, `DELETE`) the gateway requires a custom request header (for example `X-CSRF: 1`) in addition to the SameSite cookie, rejecting requests without it with `403`.
- Sign-out clears the local session and calls Auth0's logout endpoint. Session idle and absolute lifetimes are configured in the gateway and documented.
- The `returnUrl` must be a local path; absolute or protocol-relative URLs are rejected to prevent open redirects.

## Accounts service

| Method and path | Permission | Behavior |
|---|---|---|
| `POST /api/accounts/sync` | Authenticated user | Called by the gateway after sign-in. Finds the identity by `(issuer, subject)`, updates profile claims and `last_login_at`, and returns the user. Returns `403` when no invited identity exists or the user is disabled. |
| `GET /api/accounts/me` | Authenticated user | Returns `userId`, `name`, `email`, `emailVerified`, `status` and the permissions from the token. |
| `GET /api/accounts/users` | `accounts:admin` | Paginated user list. |
| `POST /api/accounts/users/invitations` | `accounts:admin` | Invites a user by email; see [invitations](#invitations). Returns the created user. |
| `POST /api/accounts/users/{userId}/disable` and `/enable` | `accounts:admin` | Changes local status; disabling also takes effect in Auth0 and ends existing sessions; see [disabling users](#disabling-users). |

- Invitations record the identity at creation time, so sign-in never links accounts by matching email addresses. Linking an additional identity to an existing user is a future, explicitly verified action.
- An active, signed-in user without the required permission receives `403`; a user who is disabled or missing locally is rejected at the gateway even if Auth0 authenticated them.
- The Management API client secret and the gateway client secret are provisioned like the existing development secrets and are never logged or committed.
- Role assignment remains in Auth0 for this phase; an admin UI for roles is not included.

### Invitations

1. The accounts service stores the `user_account` with status `invited` before calling Auth0, so a failure cannot leave an Auth0 user with no local record.
2. It creates the Auth0 database-connection user through the Management API and stores the `user_identity` using the issuer and the returned Auth0 `user_id` as the subject.
3. It sends the invitee a password-set email through Auth0's email provider (a password-change ticket sent by Auth0, not by this service). The ticket URL is never returned to the browser or logged.
4. If any step fails, the invitation is left in `invited` with no identity or with an unsent email, and the endpoint returns an error. Retrying the same email resumes from the failed step: it reuses the local row, finds an existing Auth0 user by email on the database connection instead of creating a duplicate, and resends the email.
5. An invited user becomes `active` on first successful sync. Tests cover each failure point and the retry path.

### Disabling users

Disabling fails closed:

1. In one transaction, the accounts service sets status to `disabled` and inserts an `accounts.session_revocation` row for the user. From this point `/sync` rejects the user.
2. It blocks the user in Auth0 and revokes their Auth0 refresh tokens.
3. A background worker calls the gateway's internal revocation endpoint for each pending `session_revocation` row, retrying with backoff until it succeeds, then marks the row completed. Failures are logged and visible in the accounts service's health status.
4. As a backstop, the gateway re-checks account status through the accounts service when it refreshes a token and at least every 60 seconds for each active session, caching the result for no longer than that. If the status check fails, the gateway refuses the request rather than forwarding it.

Gateway access normally ends immediately, and within 60 seconds even if revocation fails. Existing access tokens stay valid until they expire, so direct calls to an API on the internal network remain possible for at most the access-token lifetime; this residual window is documented and tested. Tests cover revocation failure, retry and the status-check backstop.

### First administrator

With invite-only access, no one can invite the first user through the API. A one-time bootstrap command in the accounts service (for example `dotnet run --project src/Devices.Accounts.Api -- bootstrap-admin --auth0-user-id <id>`) takes an existing Auth0 user, creates the matching active `user_account` and `user_identity`, and assigns the `accounts:admin` role through the Management API. It refuses to run when an active administrator already exists. Once building access is delivered, a matching Building Control command makes that user owner of the existing seeded building, and refuses to run when the building already has an owner. The command and the manual Auth0 tenant setup it depends on are documented in the development environment guide.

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
- `accounts_app` receives only the permissions it needs on `accounts` and no access to `control` or `telemetry`; tests verify the denial. This supersedes the earlier [development environment note](development-environment-spec.md#data-and-database) that users might live in the `control` schema.

#### Conventions for every new table

These apply to every table this specification adds, in the `accounts`, `gateway` and `control` schemas:

- `id uuid PRIMARY KEY DEFAULT uuidv7()`, with external or protocol identifiers in separate columns that have their own uniqueness constraints.
- `created_at` and `updated_at` as `timestamptz NOT NULL DEFAULT clock_timestamp()`, with a `BEFORE UPDATE` trigger using the schema's `set_updated_at()` function.
- Each new schema (`accounts`, `gateway`) has its own `schema_version` singleton table and versioned scripts in `database/<schema>/`, and fails visibly at startup on an incompatible schema, matching `control` and `telemetry`. Tables added to `control` use a new versioned `control` migration.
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
- Rows older than 90 days are deleted by a bounded background cleanup. Audit records are append-only for the application roles: they can insert and read, but not update or delete, except through the retention cleanup.
- Reading audit records through the API or UI is not part of this phase.

## API authorization

Each API registers ASP.NET Core JWT bearer authentication through `Devices.Security`; no custom token-parsing middleware is written.

- `Authority` is the Auth0 tenant domain and `Audience` is the single shared API identifier used by all APIs. Signing keys come from the tenant's JWKS endpoint; issuer, audience, lifetime and signature are validated. The BFF holds one access token per session and forwards it to whichever API a request targets; each API enforces its own permissions.
- A fallback authorization policy requires an authenticated user, so a new endpoint is protected unless it is explicitly marked anonymous. Only liveness/readiness health endpoints are anonymous, and they return no building or user data.
- Missing or invalid tokens return `401`; a valid token without the required permission returns `403`. Both use problem details and never echo the token.
- APIs are reachable only on the internal Compose network and still validate the token themselves; the gateway is not the only check.

| API | Endpoints | Permission |
|---|---|---|
| Building Control | `GET` controllers, controller snapshot, building view, design status, status, capabilities | `simulator:read` |
| Building Control | `POST`/`DELETE` sensor, fault and scenario endpoints | `simulator:mutate` |
| Building Control | `/building-editor` and its `save`, `retry`, `retry-cleanup` and `default-design` endpoints | `building:edit` |
| Instrumentation | `GET` telemetry, events and status | `telemetry:read` |
| Accounts | See [accounts service](#accounts-service) | As listed |
| Gateway (internal only, not routed to browsers) | `DELETE /internal/sessions/users/{userId}` | `sessions:revoke` |

`GET /api/capabilities` keeps its current response shape but derives it from the caller's permissions instead of the network checks: `mutationsAllowed` is true when the token has `simulator:mutate`, and `editorAllowed` is true when it has `building:edit`. These are independent. The current endpoint and the frontend's [mutation access](../../src/Devices.BuildingControl.Web/frontend/shared/mutation-access.ts) only allow the editor when mutations are also allowed, so that coupling is removed and tested: a user with `building:edit` but not `simulator:mutate` can use the editor but not the simulator controls.

The current local access policies and their configuration keys are removed only in the change that adds these policies, with tests proving anonymous, under-privileged and correctly privileged requests behave as specified.

## Service-to-service access

- Instrumentation polls the Building Control API using an Auth0 M2M client with the client-credentials grant. Its token uses the shared audience but carries only `simulator:read`, so it is rejected by every other permission-protected endpoint.
- The accounts service uses a separate M2M client holding only `sessions:revoke` to end gateway sessions when a user is disabled.
- In the building access phases, Building Control uses its own M2M client holding only `accounts:invite`, used solely by its [invitation provisioning worker](#building-invitations). No other client is granted `accounts:invite`, and tests verify that the Instrumentation and accounts clients, and user tokens, are rejected by the internal invitation endpoint.
- The poller caches the token and refreshes it before expiry; acquisition failures are logged without secrets and reported in Instrumentation's transport status, following the existing HTTP failure behavior.
- The M2M client ID and secret are development secrets, provisioned like the existing database and MQTT credentials.

## MQTT transport security

- Mosquitto keeps its existing per-application credentials and topic access control lists, and adds a TLS listener. The plaintext listener is disabled.
- The development setup generates a local certificate authority and broker certificate; they are not committed. Both APIs trust that CA explicitly through configuration and validate the broker hostname rather than disabling certificate validation.
- Connection failures caused by TLS are surfaced in each application's existing MQTT status, and the HTTP fallback behavior is unchanged.

## Sites and dashboard

- **Shell site:** a signed-out page with a sign-in action, and a signed-in dashboard with two cards linking to Building Control and Lighting Instrumentation. Cards for sites the user lacks permission for are hidden or shown as unavailable with explanatory text.
- **Shared header:** the signed-in user's name and a sign-out action in all three sites, from a small shared frontend module.
- **Later multi-building dashboard:** replace the two general site cards with a building list and map. Selecting a building offers its Building Control and Instrumentation views, and permitted users can create buildings or open the existing editor. The [dashboard UX concept](../ux/building-dashboard/ux.md) describes the proposed layouts and states.
- Each site calls `/api/accounts/me` on load and distinguishes loading, signed-out, forbidden, error and ready states. Building Control hides or disables controls the user lacks permission for, but the API remains the authority.
- New text, including accessibility labels and error messages, goes in the appropriate English localization resources. The shell site follows the [shared design language](../ux/design-language.md) and needs a UX guide under `docs/ux/`.
- These are separately built sites, not runtime micro-frontends; Module Federation and similar frameworks are not used.

## Building access (later phases)

These are phases 6 to 8 of the [delivery sequence](#delivery-sequence). Until building membership is delivered, system-wide permissions in [API authorization](#api-authorization) apply. Phase 6 introduces multiple buildings under those global permissions.

### Multi-building prerequisite

Per-building membership requires the [multi-building prerequisite](multi-building-dashboard-spec.md#multi-building-prerequisite), including per-building routes, runtime state and telemetry. That specification also covers the later dashboard and map.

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
- Creating a building requires `buildings:create`; editing its name or location and opening its design editor require at least `editor`, including MFA step-up. The server checks authorization on every change; hidden or disabled UI controls are not an authorization boundary.
- Editor and owner actions require the access token's `amr` claim to include `mfa`. Auth0 cannot see local roles, so this uses step-up authentication:
  1. Without `mfa`, the API returns `403` with the problem type `mfa-required`.
  2. The site shows a prompt to verify, which navigates to `/auth/login?stepUp=mfa&returnUrl=<local path>`. The failed mutation is not retried automatically.
  3. The gateway starts a new authorization request with the multi-factor `acr_values`. The post-login Action requires MFA whenever that value is requested, as well as for `accounts:admin` users.
  4. The gateway replaces the tokens in the server-side session with the new MFA-authenticated tokens, and the user retries the action.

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

See the [multi-building and dashboard specification](multi-building-dashboard-spec.md#building-dashboard-and-map) for location, map, privacy and UX requirements.

## Local development and testing

- Compose adds the gateway, accounts API, both split APIs and site assets. NGINX remains the only host-published web entry point and is bound to loopback.
- An Auth0 development tenant is required for interactive sign-in. Its domain, client IDs, audience and secrets are configured through the existing setup script and environment, not committed files. An Auth0 post-login Action requires multi-factor authentication for users with the `accounts:admin` or `building:edit` permission. In the building access phases, `building:edit` is no longer granted to users, so the Action instead requires MFA for `accounts:admin` users and whenever the gateway requests [step-up](#building-roles), and it adds the `user_account_id` and verified email claims.
- There is no sign-in bypass. Automated tests and CI smoke tests never call Auth0. They run a local test OpenID Connect issuer and configure it as the gateway's authority and the APIs' issuer, so the production code path is exercised unchanged. The test issuer is a test-only Compose service and is not referenced by the default Compose configuration.
- API tests sign JWTs with a test key and a test issuer. Accounts, gateway and audit persistence tests use the existing isolated PostgreSQL test database pattern.
- Tests cover anonymous, expired, wrong-audience, wrong-issuer and under-privileged tokens; the permission table; invite, sync, disable and unknown-identity cases; session revocation, including revocation retries and the gateway refusing requests when the revocation call or status check fails; CSRF and open-redirect rejection; M2M token refresh; audit events, retention, append-only permissions and dropped in-memory audit counts; and the schema constraints, UUIDv7 keys and `updated_at` triggers.
- Building access phases add tests for each role against each building endpoint, `404` for non-members and `403` for insufficient roles, the last-owner rule under concurrent changes, invitation expiry, revocation, rate limits, matching verified email on acceptance, identical responses for existing and unknown emails, provisioning retries, skipping revoked or expired invitations, resuming incomplete account invitations, `accounts:invite` rejection for other clients, membership checks using only the `user_account_id` claim, the claim repair refresh at sign-in, machine tokens limited to building reads, MFA step-up, and the Instrumentation access cache being scoped to user and building and expiring within 30 seconds.
- Tests cover verified-email acceptance and decline by non-members, including rejection of expired, revoked or mismatched invitations, denial of machine tokens, concurrent responses and revocation, and no membership on decline. [Dashboard validation](multi-building-dashboard-spec.md#validation-and-acceptance) covers location and map behavior.

## Acceptance criteria

1. Signing in through Auth0 from `http://localhost:5080/` shows the dashboard; sign-out ends the session at both the gateway and Auth0.
2. An uninvited or disabled user cannot sign in, and every site request through the gateway is refused within 60 seconds of the user being disabled, even if the session revocation call fails. A direct call to an API on the internal network with an access token issued before disabling can succeed only until that token expires, within the documented access-token lifetime.
3. Every API endpoint, except anonymous health endpoints, returns `401` without a valid JWT and `403` without the mapped permission. No browser-visible response, cookie or log contains an access or refresh token.
4. Building Control controls, scenarios and the editor work for users with the corresponding permission, through the gateway, with existing state and revision behavior preserved. Editor access does not require `simulator:mutate`.
5. Instrumentation receives revisioned controller snapshots by authenticated HTTP polling and per-controller telemetry by MQTT over TLS; the plaintext MQTT listener is unavailable.
6. The `accounts` schema initializes from versioned scripts; `accounts_app` cannot access `control` or `telemetry`, and other roles cannot access `accounts` without an explicit grant.
7. The removed local access policies and configuration keys are absent from code, configuration and documentation, with replacement tests in place.
8. After the building access phases, a user sees and can act on only the buildings they are a member of, within their role. Role changes apply to the next Building Control request and within 30 seconds in Instrumentation; editor and owner actions require MFA step-up; every building keeps at least one owner; and an owner can invite an email address, which the invitee accepts from the dashboard after signing in with that verified email.
   The dashboard provides a list and map of authorized buildings, supports both site links, and remains usable without map data; buildings without coordinates remain visible in the list.
9. Solution build and tests, frontend checks, Compose smoke tests, and code, security and UX reviews pass, with exact commands and results recorded.

## Delivery sequence

Each step is a separate pull request that leaves the system usable:

1. **Service split, no authentication.** Split both applications into API and site, add the gateway with YARP routing and path prefixes, update Compose, NGINX, the Dockerfile and the solution, and retire port `5081`. Existing local access policies remain in force; the gateway takes over NGINX's role as the trusted development proxy for those policies.
2. **Accounts service and sign-in.** Add `Devices.Security` with JWT validation, the `accounts` and `gateway` schemas, and the accounts API protected by JWT and its listed permissions from the start. Add Auth0 BFF sign-in, sign-out, the server-side session store and session revocation, CSRF protection, MFA for privileged users, user sync, invitations, disabling, the first-administrator bootstrap and `accounts.audit_event`. The other APIs keep their local access policies.
3. **API authorization.** Apply `Devices.Security` and the permission policies to the Building Control and Instrumentation APIs, change `/api/capabilities` and the frontend to use permissions, add the Instrumentation M2M client and `control.audit_event`, and remove the local access policies and their configuration.
4. **Shell site and administration UI.** Add the dashboard, shared header, permission-aware UI states and the user invitation and management screens.
5. **MQTT TLS.** Add certificate provisioning, the TLS listener and client configuration.
6. **Multiple buildings.** Deliver the [multi-building prerequisite](#multi-building-prerequisite) after its detailed design, with `buildings:create` and building-specific routes, telemetry and MQTT topics. Access still uses the system-wide permissions.
7. **Building roles and membership.** Add `control.building_member`, the building authorization handler, building-specific `/api/capabilities`, MFA step-up for editor and owner actions, and the owner bootstrap for the existing building. Stop granting the building-related system-wide permissions to users. Add the authorized building list and map dashboard, optional locations, and role-aware building actions.
8. **Building invitations.** Add `control.building_invitation`, `control.account_provisioning_request` and its worker, the owner invitation and member management endpoints and UI, Building Control's `accounts:invite` M2M client and the internal accounts endpoint, rate limits, and acceptance from the dashboard.

Update the affected technical guides, UX guides, [plan](plan.md), [documentation index](../README.md) and changelog in the same pull request as each behavior change.

## Deferred items

All earlier open decisions are recorded in [agreed decisions](#agreed-decisions). The following are deliberately out of this phase:

- **Emailed building invitation links:** invitees currently find pending invitations on the dashboard after signing in. Sending a notification email with an invitation link would need an email provider and single-use, hashed invitation tokens.
- **Organizations:** grouping buildings under organizations with organization-level administration.
- **Audit record access:** an API or UI for reading audit records.
- **Multi-tenancy** and organization-scoped administration, described in the [production proposal](../infrastructure/production-iot-architecture.md#user-accounts-and-sign-in).

## Related documentation

- [Project plan](plan.md) - goals, architecture and remaining work.
- [Multi-building and dashboard specification](multi-building-dashboard-spec.md) - building-scoped runtime, location, map and dashboard proposal.
- [Development environment specification](development-environment-spec.md) and [guide](../technical/development-environment.md) - Compose, NGINX, PostgreSQL and MQTT setup this work extends.
- [Building Control](../technical/building-control.md) and [Building editor specification](building-editor-spec.md) - current endpoints and local access rules being replaced.
- [Lighting Instrumentation](../technical/building-instrumentation.md) - polling and MQTT behavior affected by service-to-service access and TLS.
- [Production IoT architecture proposal](../infrastructure/production-iot-architecture.md#user-accounts-and-sign-in) - production identity requirements.

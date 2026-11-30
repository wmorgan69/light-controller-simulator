# Local development environment

## Table of contents

- [Purpose and boundaries](#purpose-and-boundaries)
- [Auth0 setup and first administrator](#auth0-setup-and-first-administrator)
- [Local access and limitations](#local-access-and-limitations)
- [Release-build and live-development modes](#release-build-and-live-development-modes)
  - [Map tile provider](#map-tile-provider)
- [PostgreSQL and fresh data](#postgresql-and-fresh-data)
- [Backup and restore](#backup-and-restore)
- [Direct-host limitations](#direct-host-limitations)

## Purpose and boundaries

The [Docker Compose project](../../deploy/docker/compose.yaml) configures the Building Control and Instrumentation APIs and sites, the shell, Accounts API, a YARP backend-for-frontend gateway, PostgreSQL, MQTT and NGINX as one local development stack. NGINX is the only host-published web entry point; the gateway serves all three sites and routes their API requests on one browser origin. Interactive sign-in uses your own Auth0 development tenant; no sign-in bypass is provided. CI alone uses the isolated test-only OIDC issuer in [`compose.test.yaml`](../../deploy/docker/ci/compose.test.yaml). Both modes and earlier source watchers have been exercised with Kiri on Windows; the shell watcher requires separate verification. Command examples here use Docker Compose CLI. This is not a production deployment, and its development credentials are not production secret storage. The [Kubernetes directory](../../deploy/kubernetes/README.md) is a placeholder for future work.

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
flowchart LR
  Browser("Local browser") -->|localhost:5080| Proxy("NGINX<br/>loopback only")
  Browser -->|consented raster tiles| Tiles("Configured map<br/>tile provider")
  Proxy -->|private ingress credential| Gateway("YARP BFF gateway<br/>OIDC, sessions, sites + routes")
  Gateway -->|/ and /users| Shell("Shell and account management")
  Gateway <-->|OIDC / Management API| Auth0("Auth0 development tenant")
  Gateway -->|/building-control/| ControlSite("Building Control site")
  Gateway -->|/instrumentation/| InstrumentationSite("Instrumentation site")
  Gateway -->|/api/building-control/*| ControlApi("Building Control API")
  Gateway -->|/api/instrumentation/*| InstrumentationApi("Instrumentation API")
  Gateway -->|Bearer token| AccountsApi("Accounts API")
  AccountsApi -->|accounts_app| Database
  Gateway -->|gateway_app encrypted tickets| Database
  InstrumentationApi -->|M2M JWT · simulator:read| ControlApi
  ControlApi -->|control_app| Database[("PostgreSQL 18+ Â· devices<br/>control + telemetry + accounts + gateway schemas")]
  InstrumentationApi -->|telemetry_app| Database
  ControlApi -->|TLS + control credentials| Broker("MQTT<br/>role-specific ACLs")
  Broker -->|TLS + telemetry credentials| InstrumentationApi
  Database --> DatabaseVolume[("postgres-data")]
  Broker --> BrokerVolume[("mqtt-data")]
  classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
```

Only NGINX's `127.0.0.1:5080` port is published. PostgreSQL, MQTT, the gateway and APIs stay on the Compose network. Open `http://localhost:5080/` for the signed-out entry or the signed-in dashboard linking Building Control at `/building-control/` and Lighting Instrumentation at `/instrumentation/` when permitted. All sites load the account profile and share account navigation. Administrators can invite and manage users at `/users`, subject to API-enforced permission and MFA. Sign-in preserves only a validated local return path; a missing or expired session is distinguished from an API outage and offers a sign-in link. Sign-out requires the same-origin CSRF header and invalidates the server ticket and local cookie before contacting Auth0 discovery. If provider metadata or the initial ID token's session ID (`sid`) is unavailable, the local session still ends; remote sign-out cannot proceed and the UI advises separately signing out of the identity provider. Otherwise, the gateway directs the browser to the discovered `end_session_endpoint` using the Auth0-supported `logout_hint` (the session ID), `client_id`, `post_logout_redirect_uri`, and `state` parameters (see [Auth0's logout documentation](https://auth0.com/docs/authenticate/login/logout/log-users-out-of-auth0) and the [RP-Initiated Logout standard](https://openid.net/specs/openid-connect-rpinitiated-1_0.html)). No ID, access, or refresh token is included in the response or redirect. The registered post-logout URI is the static `/auth/signed-out` callback; the callback validates `state` before redirecting locally. The legacy `/v2/logout` `returnTo` parameter is not used. Provider callback failures show a safe recovery page without forwarding provider error details. Browser code receives no access or refresh tokens. Their public API routes are `/api/building-control/*` and `/api/instrumentation/*`; the gateway rewrites these to the APIs' existing `/api/*` endpoints. Port `5081` is retired with no redirect. The gateway holds encrypted OIDC tickets and tokens in the `gateway` schema and forwards access tokens to the APIs; the Accounts API keeps invite-only user identities and roles in the separate `accounts` schema. Building Control and Instrumentation independently validate JWTs and enforce permission policies; only `/health/live` is anonymous.

After authorization, the page keeps unsaved work mounted but hidden during account rechecks and access loss; restoring the same account restores the work. Switching accounts discards it. Reauthentication and provider sign-out open another tab to preserve the original page; allow pop-ups when signing out. Reloading or closing the page still loses unsaved work. See the [shell UX](../ux/shell/ux.md) for recovery states and the [accounts specification](../plans/accounts-and-sign-in-spec.md#invitations) for incomplete-invitation recovery.

Instrumentation's service-to-service poll uses `http://simulator-api:8080` with an M2M bearer token on the private Compose network. This is unencrypted HTTP: the token and API traffic are not protected from other network participants. Treat this as a local-development-only limitation, do not expose the network, and do not claim production transport security. A production deployment must use HTTPS/TLS for this internal hop; mTLS is recommended where mutual service authentication is needed.

The host port can be changed through `DEV_CONTROL_PORT` before Compose starts (for example, `5082`). Use that same `localhost` port for both sites. NGINX rejects unexpected hosts and client-supplied forwarding headers and replaces any client-supplied gateway-ingress header with its private credential. The gateway rejects requests without that credential, removes it and other untrusted headers before proxying, and attaches the session's access token to API requests. Each API validates the JWT and checks endpoint permissions; the ingress credential does not grant API permissions. NGINX adds `Content-Security-Policy: frame-ancestors 'none'` and `X-Frame-Options: DENY`, preventing either site from being embedded in frames; these headers do not authenticate users. The ingress credential is a development-only shared secret, not user authentication or protection against privileged Docker access; keep the Compose network and credentials private.

## Auth0 setup and first administrator

The default Compose file deliberately does not start an identity-provider simulator. Configure a separate Auth0 development tenant; never use production tenant credentials or commit real values to `.env.example`.

To provision the API, permissions, administrator and Building Creator roles, and five clients, run the setup script from Linux or WSL with Python 3 installed:

```bash
bash deploy/auth0/auth0-dev-setup.sh --domain YOUR-TENANT.us.auth0.com
```

The script prompts for a Management API access token without echoing it, including long tokens pasted into the terminal. In Auth0, open **Applications > APIs > Auth0 Management API > API Explorer** to obtain a short-lived [test token](https://auth0.com/docs/secure/tokens/access-tokens/management-api-access-tokens/get-management-api-access-tokens-for-testing). Paste the access token itself, not the client ID, client secret or a complete HTTP header. A leading `Bearer ` prefix is also accepted. Ensure it has `read:clients`, `read:client_keys`, `create:clients`, `update:clients`, `read:resource_servers`, `create:resource_servers`, `update:resource_servers`, `read:roles`, `read:role_members`, `create:roles`, `update:roles`, `read:client_grants`, `create:client_grants`, `read:connections`, and `update:connections`; a token without these scopes cannot complete setup. The token is used only for provisioning; it is not the Accounts application's Management API credential. The script accepts the Auth0 tenant's `.auth0.com` hostname, not a custom domain.

The script prints unquoted Auth0 entries for `.env`, including client secrets, to standard output only after successful provisioning. It rejects values that cannot safely be printed unquoted. Copy them privately into the existing root `.env`; do not commit, share, or capture that output in logs. It does not write or overwrite `.env`. Use `--audience`, `--connection`, or `--port` to override the defaults (`https://devices-api.example`, `Username-Password-Authentication`, and `5080`). The database connection must already exist.

Existing matching resources, including `Devices Local Gateway` or resources from a previous run, are not adopted by default. Review them first, then add `--adopt-existing` to allow the script to update **all** matching named clients and administrator role and print the clients' existing secrets. It preserves existing gateway URLs and other connection clients, restricts the gateway to authorization-code and refresh-token flows and the machine clients to client-credentials flow, enables rotating refresh tokens, and adds the required grants. It creates a `Building Creator` role with only `buildings:create` on the selected API, without assigning it to users. It reuses that role only if its permissions already match exactly; otherwise it stops without modifying it. Assign the role to authorized creators separately, then sign in again. It refuses ambiguous names, another API using the same identifier, or an existing client grant with different permissions. It will not add administrator permission to an existing role with members. A failure can leave partially created resources; review them before retrying. In particular, if `Building Creator` was created without its permission, review its members and either finish configuring it manually or remove the unused role before retrying with `--adopt-existing`. Avoid concurrent tenant configuration changes during setup. Use only a development tenant.

Setup creates new APIs with RBAC, permission-bearing tokens, offline access and RS256 enabled. It does not modify existing APIs and requires those settings and all required scopes to already be present. Review direct and role permission assignments and configure any missing API settings separately before retrying, because those changes could grant users effective access.

The script retries HTTP 429 responses up to five times per request, honoring `Retry-After` and Auth0's rate-limit reset header with a maximum wait of 60 seconds per retry. It stops visibly if that wait or the retry limit is exceeded. Other HTTP and connection failures are not retried; a failed mutation may have completed, so review existing resources before rerunning.

The setup script does **not** disable database self-sign-up, configure the email provider, MFA or post-login Action, or create the first user. It also does not set the gateway application's ID-token signing algorithm; set it to RS256 in the application's **Settings > Show Advanced Settings > OAuth > JsonWebToken Signature Algorithm**. Complete those steps below before using the stack. For invite-only access, disable self-sign-up on the configured database connection.

To create the account-ID and MFA Actions separately from Linux or WSL:

```bash
bash deploy/auth0/auth0-mfa-setup.sh --domain YOUR-TENANT.us.auth0.com
```

The short-lived Management API token requires `read:clients`, `read:roles`, `read:actions`, `create:actions`, `read:mfa_policies`, and `update:guardian_factors`. The script prompts for the token without echo and requires confirmation of the tenant before making changes. It enables OTP, derives privileged role names from the roles granting `accounts:admin` or `building:edit` on the chosen `--audience`, and creates and deploys `Devices Local Account ID` and `Devices Local MFA` Actions. When prompted, attach the account-ID Action followed by the MFA Action **last** in the Login flow using the Auth0 dashboard and apply the flow; the script then checks the order. The script does not replace the flow through the API, which could overwrite concurrent changes. If an account-ID Action is already bound, use `--account-action-id YOUR-ACCOUNT-ID-ACTION-ID` to reuse it instead. Use the Action ID, not its binding ID, and verify its deployed code is the repository's account-ID Action configured with the required secrets below. The script stops if either Action it needs to create already exists. It does not create users, assign roles, or run administrator bootstrap. The role list is a snapshot: update the Action secret and redeploy it when role permissions change.

The script does not change the tenant-wide MFA policy. If Action-only prompts are desired, review other applications before manually setting the policy to **Never** in Auth0: this removes the tenant-wide MFA policy for **all** applications and can weaken their security. A failed request can leave partial changes; inspect the Auth0 dashboard before retrying. If the account-ID Action was deployed but MFA was not created, verify its code and secrets, attach it to the Login flow, apply the flow, then rerun with `--account-action-id` and its Action ID. If an MFA Action already exists, inspect its deployment, code and secrets and finish setup manually rather than rerunning the script. The script deliberately refuses to overwrite an existing Action. The user must enroll an MFA factor during sign-in, and live sign-in and editor access still need verification.

To create a disposable database user separately, run the following in Linux or WSL with Python 3:

```bash
bash deploy/auth0/auth0-create-test-user.sh --domain YOUR-TENANT.us.auth0.com
```

Confirm the displayed development tenant by typing `CREATE` followed by its exact hostname, then enter the test email, a short-lived Management API token with `create:users`, and a password twice. This confirmation does not establish that the tenant is non-production; verify it yourself. The Management API token and password are entered without echo; do not put them in command arguments, share them, or record the terminal session. The token's client must be enabled for the selected database connection. Use `--connection` if its name differs from `Username-Password-Authentication`. The script creates one user without marking the email verified, sending a verification email, assigning roles, enrolling MFA, or running bootstrap. It does not update existing users. In Auth0 **User Management > Users**, select the user and choose **Actions > Send Verification Email**, then complete verification using that email. Enroll MFA when signing in, and use the separate bootstrap command below if an initial administrator is needed. A request failure can have an uncertain outcome; inspect the Auth0 dashboard before retrying. Find the new user's ID in the dashboard. Never use a production tenant.

For HTTP 400, check that the named connection exists, is enabled, and supports database user creation, and that the password satisfies its configured policy. The script reports a recognized password-strength error without printing provider details; otherwise, inspect the relevant entry in **Monitoring > Logs** in Auth0, if available. Do not share raw logs, passwords, or tokens.

Alternatively, provision the resources manually:

1. Register a **Regular Web Application** for the gateway and set its ID-token signing algorithm to RS256. Add `http://localhost:5080/auth/callback` as an allowed callback URL, `http://localhost:5080/auth/signed-out` as an allowed logout URL, and `http://localhost:5080` as an allowed web origin. Enable refresh-token rotation and allow the `openid`, `profile`, `email` and `offline_access` scopes.
2. Register one custom API using the shared identifier for `AUTH0_AUDIENCE`, RS256 signing, and RBAC with permissions included in access tokens. Create the permissions used by this phase: `telemetry:read`, `simulator:read`, `simulator:mutate`, `building:edit`, `accounts:admin`, `sessions:revoke`, `buildings:create` and `accounts:invite`. Create an administrator role containing `accounts:admin`; record its role ID for `AUTH0_ADMIN_ROLE_ID`.
3. Create an Auth0 Management API machine-to-machine application for Accounts administration. Grant only the Management API scopes needed to find/create/update database users and read/assign the administrator role (`read:users`, `create:users`, `update:users`, `read:roles`, `read:role_members`, `create:role_members`). Set its client ID, secret and the Management API audience in the matching `AUTH0_MANAGEMENT_*` variables.
4. Create a separate machine-to-machine application authorized for the shared API audience with only `sessions:revoke`. Set its ID and secret in `AUTH0_REVOCATION_*`. The accounts worker uses this client only for the gateway's internal session-revocation route.
5. Create a separate machine-to-machine application authorized for the shared API audience with only `simulator:read`. Set its ID and secret in `AUTH0_INSTRUMENTATION_CLIENT_ID` and `AUTH0_INSTRUMENTATION_CLIENT_SECRET`. Instrumentation uses this client only for ID-only building discovery and the scoped controller snapshot endpoint.
6. Create a separate machine-to-machine application for Building Control with only `accounts:invite` on the shared API audience. Set `AUTH0_BUILDING_INVITATION_CLIENT_ID` and `AUTH0_BUILDING_INVITATION_CLIENT_SECRET`; these credentials are separate from the other machine clients.
7. Enable the Auth0 database connection for the gateway application, configure the tenant email provider and password-change email template, and set `AUTH0_DATABASE_CONNECTION` to its exact connection name. Auth0's `POST /dbconnections/change_password` endpoint sends the password-change email; the service does not create a Management API ticket and falsely treat the returned URL as an email.
8. Enable an Auth0 MFA factor, such as OTP, in **Security > Multi-factor Auth**. To prompt only when Actions require it, Auth0's default MFA policy must be **Never**; changing this policy affects the entire tenant, so review other applications first. **Always** continues to prompt other users too. Create a **Login / Post Login** Action using [`auth0-mfa-action.cjs`](../../deploy/auth0/auth0-mfa-action.cjs). Before deploying it, add the Action secrets `DEVICES_GATEWAY_CLIENT_ID` (the gateway client ID) and `DEVICES_MFA_ROLES` (a JSON array of every Auth0 role name granting `accounts:admin` or `building:edit`, for example `["Devices Local Administrator"]`). A missing gateway client ID denies **all tenant logins**, including other applications; set both secrets before attaching the Action. Deploy it, place it last in the Login flow, and apply the flow without removing the separate account-ID Action. The MFA Action applies only to the configured gateway: it requires MFA for configured roles and the gateway's MFA step-up `acr_values`, and marks those access tokens with `https://devices.example/mfa_required: true`. Update the role list whenever privileged roles change; Auth0's Action event supplies role names, not API permissions. Unmapped privileged permissions fail closed at the API. To avoid relying on unverified MFA proof on refresh, the Action denies all gateway refresh-token exchanges; all gateway users must sign in again when their access token approaches expiry. It rejects unsupported gateway authentication flows. Permission-based administration requires the validated access token's MFA marker or `amr: mfa`; building editor and owner actions specifically require Auth0 to supply `amr: mfa` in the access token, which the Action cannot set. Verify ordinary and privileged sign-in, refresh and step-up with the development tenant before relying on them.
9. Accounts sync updates email and verification atomically: when the email is unchanged, a missing trusted verification claim preserves the stored state; when the address changes, a missing claim clears verification until a trusted `true` claim arrives. Never set verification from an unverified profile field.
10. Add and deploy [`auth0-account-id-action.cjs`](../../deploy/auth0/auth0-account-id-action.cjs) as a separate post-login Action in the Login flow before the MFA Action. Configure its secrets `DEVICES_GATEWAY_CLIENT_ID` as the gateway client ID and `DEVICES_API_AUDIENCE` as the exact shared API identifier. Existing deployments must add both secrets and redeploy the updated Action. Confirm the MFA Action remains last, then apply the flow. The account-ID Action issues the local account ID from Auth0 application metadata and the provider email and verification state as namespaced access-token claims only for the configured gateway and API audience; missing configuration produces no claims and an Auth0 Action error log. Remove any duplicate Action that writes the same email claims. If Accounts repairs a missing or incorrect account ID, the first sign-in fails because the MFA Action denies the refresh needed to verify the repair. Retry sign-in to obtain a new token from the repaired metadata; if it still fails, check the account-ID Action and Auth0 configuration. Verify sign-in, refresh denial and step-up in the development tenant.

Set `AUTH0_DOMAIN` to the tenant host name only (no scheme or path), set `AUTH0_MANAGEMENT_AUDIENCE` to `https://<domain>/api/v2/`, and fill in the remaining tenant-specific values in the private `.env`. Restart Compose after changing credentials or configuration:

```bash
docker compose --project-directory . -p devices -f deploy/docker/compose.yaml up --build -d
```

For the first administrator, create an existing user in the configured Auth0 database connection with a verified email, then run the one-time bootstrap using that Auth0 user ID:

```bash
docker compose --project-directory . -p devices -f deploy/docker/compose.yaml exec accounts-api \
  dotnet Devices.Accounts.Api.dll bootstrap-admin --auth0-user-id 'auth0|existing-user-id'
```

The command refuses to bootstrap another administrator after one is active. The user must enroll and pass MFA before the gateway establishes a session. A fresh building catalog is empty, and `accounts:admin` does not grant building creation: assign `buildings:create` to an initial creator in Auth0. That user becomes the owner when they create a building. Open `http://localhost:5080/` to sign in; after authentication, use the dashboard to open permitted sites. There is no sign-in bypass. Administrators can manage users at `/users` or use the Accounts API documented in [`Accounts.http`](../../src/accounts/api/Accounts.http); invitations require the Auth0 email provider and are resumable by retrying the same email.

The Auth0 configuration uses Authorization Code + PKCE, a confidential gateway client, rotating refresh tokens, a server-side ticket store, validated issuer/audience/signature/lifetime, and no password endpoint in this application. Local HTTP development/testing uses localhost-compatible HttpOnly session, nonce and correlation cookies and requests a query-mode callback so browsers send the Lax correlation cookie on the cross-site redirect. The local proxy omits query strings and referrers from access logs, suppresses callback-location error logs, and sends `Referrer-Policy: no-referrer`. Production requires Secure cookies and keeps the form-post callback. The test-only issuer and its fixed fake credentials are restricted to `compose.test.yaml`; never use that overlay for a normal development or production stack.

## Local access and limitations

From Linux or WSL at the repository root, provision local secrets:

```bash
bash deploy/docker-dev-setup.sh
bash deploy/mqtt-tls-setup.sh
```

The scripts require Bash and OpenSSL. The first writes `.env`, containing generated PostgreSQL, runtime and migration-role database, MQTT-role, API proxy and distinct gateway ingress secrets. The second creates a development-only CA and broker certificate in ignored `.secrets/mqtt`; it also works independently for existing installations without changing `.env` or database volumes. It refuses to overwrite an existing certificate directory. Docker and a running Docker-compatible engine are required to start the stack, not to generate the credentials. Auth0 tenant values are placeholders in `.env.example`; configure the required tenant settings separately before starting Compose. Never commit actual credentials or send them to support.

`deploy/docker-dev-setup.sh` creates a complete fresh credential file and refuses to overwrite any existing `.env`; its former phase-specific secret-upgrade flags are not supported. If an existing credential file lacks current role values, preserve it and its database volume, then plan an explicit fresh isolated setup or deliberate credential rotation. Generating new passwords does not change passwords stored in a PostgreSQL volume. Compose and the gateway fail closed if the gateway ingress credential is missing or invalid; it must differ from `DEV_PROXY_SECRET`. Recreate NGINX and gateway together after changing either credential.

The current broker uses separate `control` and `telemetry` accounts with scoped ACLs and TLS. There is no temporary legacy-cleanup broker identity or old-topic cutover workflow. The durable control cleanup queue remains for retained messages belonging to controllers removed from an active design.

The Compose examples below use `docker`. If WSL only exposes the Windows CLI, use `docker.exe compose` in place of `docker compose` for startup and shutdown, and use a repository path accessible to that Windows CLI.

Run the Compose commands from the repository root. `--project-directory .` keeps
build paths and the existing root `.env`; `-p devices` preserves the previous
project and its `devices_postgres-data` and `devices_mqtt-data` volumes. Since
the Compose files are passed explicitly, Compose does not automatically load
`compose.override.yaml`. To retain a local override such as a loopback-only
PostgreSQL port, move it to `deploy/docker/compose.override.yaml`. The start
script loads this file when present. For manual Compose commands, add
`-f deploy/docker/compose.override.yaml` after the base file in every command
that starts or recreates services. Keep local overrides out of source control.

The script refuses to overwrite an existing `.env`. It creates the file with `umask 077`; on WSL Windows-mounted filesystems, access permissions depend on the mount configuration and Windows ACLs. Keep it private and out of source control. Preserve the existing `.env` when reusing the database volume: PostgreSQL initializes its role passwords only on a fresh volume, so generating a new `.env` alone breaks database access. Rotate existing database role passwords deliberately, or back up the data and explicitly reset the database volume before provisioning a fresh credential set. Resetting the volume deletes its data. These credentials are development-only.

The default browser URL is `http://localhost:5080/` for the shell. Use the `localhost` hostname, not a direct container address. The single published port can be overridden in the shell before running Compose:

```bash
export DEV_CONTROL_PORT=5082
```

Compose binds the selected ports on loopback. Keep them distinct and available. Clear or change these environment variables when returning to the defaults. Browser API requests require an authenticated gateway session and the corresponding permission; direct API callers need a valid JWT. MQTT control and telemetry connections use distinct generated passwords and broker accounts with role-specific topic ACLs; do not share these credentials.

MQTT uses TLS on internal port `8883`; there is no plaintext listener or published broker port. The broker certificate covers `mqtt` and `localhost`. Both APIs set `Mqtt:Host=mqtt` and `Mqtt:CaCertificatePath=/opt/mqtt-tls/ca.crt`; they validate the configured CA, certificate lifetime, server purpose and hostname. Missing or invalid CA files, hostname mismatches and TLS handshake failures leave MQTT unavailable in the transport status; HTTP control and polling continue independently. Revocation is not checked for the local CA. Protect `.secrets/mqtt/ca.key` and `broker.key`; neither is committed, and the CA private key is not mounted into any container. The broker receives only its certificate and key; the APIs receive only the CA certificate.

For direct-host use, configure `Mqtt:Host=localhost`, `Mqtt:Port=8883` and `Mqtt:CaCertificatePath` to the CA file, and arrange a separately reachable TLS broker (Compose does not publish its port). Use a certificate matching the actual configured hostname. The local certificates are development-only; production requires an independently managed CA, broker certificate, secret storage, rotation, revocation strategy and broker authorization. To rotate development certificates, stop the stack, back up and deliberately remove the old `.secrets/mqtt` directory, rerun the TLS setup, then recreate the broker and both APIs together. Losing the CA requires redistributing the new public CA to all clients. Filesystem modes on Windows-mounted WSL paths depend on Windows ACLs; restrict access to the private keys.

## Release-build and live-development modes

The release-build mode publishes both APIs and the gateway in Release configuration, builds each static site, and runs all services through Compose:

```bash
bash deploy/docker-dev-start.sh
```

The start script requires the existing root `.env`, uses the `devices` Compose project and includes `deploy/docker/compose.override.yaml` when present. It uses `docker` or, if unavailable, `docker.exe` and propagates Compose failures. To invoke the equivalent manually, use `docker compose --project-directory . -p devices -f deploy/docker/compose.yaml up --build -d`, adding the override as described above.

Changing application or frontend source requires rebuilding the affected image(s). Despite the optimized Release build, the Compose applications run with `ASPNETCORE_ENVIRONMENT=Development` to support this local-only proxy/editor path. This mode is not production-ready.

The live-development mode overlays source mounts, .NET watchers for the APIs and gateway, and frontend watchers:

```powershell
docker compose --project-directory . -p devices -f deploy/docker/compose.yaml -f deploy/docker/compose.dev.yaml up --build -d
```

The .NET and Vite watchers poll mounted source files so changes are detected on Kiri. Vite rebuilds frontend assets into named volumes; reload the browser to see them. Backend changes are applied by `dotnet watch`, which may restart the application.

Both modes use the same Compose project, database and broker volumes. Stop one mode before starting the other; do not run two Building Control instances against the same database. Building Control holds a PostgreSQL advisory owner lease and stops if its lease connection fails. This is fail-stop single-instance protection, not distributed fencing or high availability. For ordinary shutdown, use the same Compose options as startup with `down`; it preserves named volumes. Adding `--volumes` deletes the database and broker data and must be treated as a destructive reset.

Compose waits for PostgreSQL connectivity, then runs separate one-shot control and telemetry schema initializers before starting their APIs. A fresh control schema is created by [`001_initial.sql`](../../database/control/001_initial.sql) at version 2, including `details_revision`; the telemetry initializer remains fresh-only at version 1. The Control API validates version 2 at startup; the Instrumentation API validates telemetry version 1. Older or incompatible schemas fail without modifying their data; control-schema upgrades are not provided. Accounts and Gateway keep their own current schema setup; Compose does not expose a complete application readiness check. The scoped `/api/buildings/{buildingId}/status` endpoints describe transport availability, not database health. Inspect `ps` and service logs using the same Compose options as startup, as well as the websites. If any per-building lease connection fails, Building Control stops; after PostgreSQL recovers, start the services again with the same options and `up -d`.

### Map tile provider

The gateway defaults `Map:TileUrl` to `https://tile.openstreetmap.org/{z}/{x}/{y}.png` with linked OpenStreetMap attribution. To change providers without rebuilding, set `Map__TileUrl`, `Map__AttributionText`, and `Map__AttributionUrl` in the Compose environment and restart the gateway. Custom providers require both attribution settings. The template must use HTTPS and include `{z}`, `{x}` and `{y}`; credentials, fragments and unsupported placeholders are rejected at startup. The attribution label must be nonblank and its URL must use HTTPS. These values are returned to browsers by `/map/config` and are public, so do not put secrets in them.

OpenStreetMap's [tile policy](https://operations.osmfoundation.org/policies/tiles/) requires visible attribution, a valid browser Referer and normal browser caching, and prohibits bulk prefetching and offline downloads. The shell sets an origin-only cross-site referrer policy so a tile provider does not receive building IDs from the page URL. Review the selected provider's terms, privacy policy and retention before deployment; tile requests disclose the client IP and viewed area.

## PostgreSQL and fresh data

PostgreSQL 18 or later is required for database-generated UUIDv7 primary keys. One database named `devices` contains four schemas: `control`, `telemetry`, `accounts` and `gateway`. The Accounts API stores invited identities, account status, audit events and the session-revocation outbox in `accounts`; the gateway stores encrypted tickets in `gateway`. Control and telemetry have separate initialization owner roles (`control_migrator`, `telemetry_migrator`) and runtime roles (`control_app`, `telemetry_app`); Accounts and Gateway likewise use separate schema-owner and app roles. Runtime accounts do not own their schemas. `accounts_app` and `control_app` have append/read access to their audit rows and can invoke bounded 90-day retention functions, but cannot update or delete audit rows. Runtime roles can read but cannot modify their schema version markers. Stable controller, event and design entity IDs remain distinct from PostgreSQL UUID primary keys.

On a new PostgreSQL volume, the entrypoint creates the database roles and schemas. For a fresh control schema, its initializer applies [`001_initial.sql`](../../database/control/001_initial.sql) at version 2, including multi-building constraints, audit structures and `details_revision`. The telemetry initializer remains fresh-only and creates version 1. The Control API validates version 2 and the Instrumentation API validates telemetry version 1; runtime APIs do not apply DDL. The Control catalog starts empty; creating a building also creates its initial design and creator's owner membership. Older or unversioned schemas fail without data loss. Reusing an existing PostgreSQL volume does not rerun the entrypoint's role/schema setup, and older volumes may lack the current roles or schemas. Such volumes are not automatically repaired or upgraded; back them up and choose an explicitly fresh, isolated volume/project or plan a separate data migration. This setup does not migrate or import SQLite files; existing SQLite files and volumes are left untouched and are not read by these applications.

`BUILDING_LIMIT` configures the maximum number of persisted buildings and runtime stores in Compose; it defaults to `10`. Building Control fails startup if the database already exceeds the configured limit, and a create request at the limit returns `409` without inserting a building. Set the same limit for both applications; increasing it intentionally increases the per-process memory and polling work budget.

The [current control schema](../plans/building-editor-spec.md#current-control-schema) uses version 2; telemetry remains version 1. The fresh-start implementation exposes only building-scoped HTTP routes and MQTT subscriptions. The cleanup queue clears retained messages for controllers removed from active designs.

For an intentional local reset, first stop the applications and back up any data you want to keep. From the repository root, `docker compose --project-directory . -p devices -f deploy/docker/compose.yaml down --volumes` deliberately deletes the Compose PostgreSQL volume **and** broker volume, including control, telemetry, account and gateway data and retained MQTT messages. It does not remove existing SQLite files or volumes. This command is destructive and is never run by application startup. Use it only after confirming the Compose project and exact volumes; otherwise select a new isolated project/volume for a fresh environment. Start the intended application version with the release-build command above to initialize fresh data, including any needed local override. Ordinary `down` preserves the volumes. Restore backups only with compatible application and schema versions.

Runtime simulator state such as room presence, faults and light states remains in memory and resets when Building Control restarts. Saved designs, telemetry and event records are persisted. A restored database does not restore in-memory device state or MQTT retained messages.

## Backup and restore

Automatic backups are not configured. A custom-format `pg_dump` of the complete `devices` database includes all four schemas, so design revisions and instrumentation state can be recovered together. With the Compose database service running and healthy, use its `pg_dump`/`pg_restore` tools from inside the container because the PostgreSQL port is not published to the host. Keep a copied backup outside the Compose volumes and protect it as sensitive development data. Database dumps do not contain Compose credentials, `.env`, or MQTT broker retained messages. Back up PostgreSQL and Mosquitto data together when a consistent application restore is required. Restore only with compatible application and schema versions; starting older code against version 2 is not a rollback.

Example PowerShell procedure (the restore replaces objects in the target database):

```powershell
$backupDirectory = Join-Path $HOME 'devices-backups'
New-Item -ItemType Directory -Force $backupDirectory | Out-Null
docker compose --project-directory . -p devices -f deploy/docker/compose.yaml exec postgres sh -c 'mkdir -p /opt/backups && PGPASSWORD="$POSTGRES_PASSWORD" pg_dump --format=custom --username=postgres --dbname=devices --file=/opt/backups/devices.dump'
if ($LASTEXITCODE -ne 0) { throw 'PostgreSQL backup failed.' }
docker compose --project-directory . -p devices -f deploy/docker/compose.yaml cp postgres:/opt/backups/devices.dump (Join-Path $backupDirectory 'devices.dump')
if ($LASTEXITCODE -ne 0) { throw 'Copying the PostgreSQL backup to the host failed.' }
```

Before restoring, stop both applications, retain a separate copy of the current data, and copy the chosen dump into the running database container:

```powershell
docker compose --project-directory . -p devices -f deploy/docker/compose.yaml stop simulator-api instrumentation-api
docker compose --project-directory . -p devices -f deploy/docker/compose.yaml cp (Join-Path $backupDirectory 'devices.dump') postgres:/opt/backups/devices.restore.dump
if ($LASTEXITCODE -ne 0) { throw 'Copying the restore file into PostgreSQL failed.' }
docker compose --project-directory . -p devices -f deploy/docker/compose.yaml exec postgres sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" pg_restore --clean --if-exists --exit-on-error --username=postgres --dbname=devices /opt/backups/devices.restore.dump'
if ($LASTEXITCODE -ne 0) { throw 'PostgreSQL restore failed; do not start the applications until it is resolved.' }
docker compose --project-directory . -p devices -f deploy/docker/compose.yaml up -d
```

The restore requires the Compose-created database roles to exist and a backup compatible with the application schema. Add any local override to the final `up` command as described above so it is not removed when services are recreated. It does not roll back application versions or automatically migrate restored schemas. Verify both applications start and inspect their status after recovery. This procedure was exercised against a disposable Kiri Compose stack; validate your own backups and recovery process before relying on them. Do not remove the Compose volumes as part of ordinary shutdown.

## Direct-host limitations

The applications are PostgreSQL-only: each requires its configured PostgreSQL connection strings, including separate initialization and runtime credentials. No SQLite fallback is provided. Default Compose does not publish PostgreSQL or MQTT ports, so direct `dotnet run` processes cannot use its internal service names from the host. A direct-host setup needs a separately reachable PostgreSQL instance, current schemas and role grants; run the control and telemetry initializers with their respective owner credentials before the APIs. MQTT can be configured separately.

Direct-host API processes do not use the gateway's browser session. They require `Security:Authority` and `Security:Audience`; callers must provide a valid JWT, and building routes enforce the caller's membership role or explicitly allowed machine permission. Editor and owner actions also require MFA. Instrumentation additionally requires its Auth0 M2M client credentials. Building Control requires `Accounts:BaseUrl`, `Auth0:Domain` and its dedicated `Auth0:BuildingInvitationClientId` and `Auth0:BuildingInvitationClientSecret` for invitation provisioning. Building Control runtime uses only the `control_app` database credential; initialize the schema beforehand with the separate `control_migrator` credential. Instrumentation uses its separate `telemetry_migrator` only for initialization. The split API projects do not serve site files; use the gateway/Compose stack for browser access. Do not expose APIs or the Compose gateway port through non-loopback bindings, tunnels or another proxy. Development credentials and a development Auth0 tenant do not provide production secret storage, operational monitoring, backup, high availability or distributed ownership guarantees.

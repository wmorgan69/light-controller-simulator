# Multi-building and dashboard specification

**Status: multi-building runtime, membership authorization, invitations and the map dashboard are implemented and locally deployed.** Automated and browser checks, including public OpenStreetMap imagery, are recorded under [Validation and acceptance](#validation-and-acceptance). Deployment-specific authenticated multi-building flows and real telemetry still require live checks; live MFA was confirmed separately by the application operator. A fresh catalog starts empty, and building lists and actions use membership roles. Initializers do not reset existing data; incompatible schemas fail closed. Identity, building roles, membership and invitations are specified in [accounts and sign-in](accounts-and-sign-in-spec.md#building-access-phases-7-8). The accompanying designs are static UX concepts, not screenshots of the implementation.

## Table of contents

- [Scope and dependencies](#scope-and-dependencies)
- [Multi-building prerequisite](#multi-building-prerequisite)
- [Runtime, leases and deployment limit](#runtime-leases-and-deployment-limit)
- [Fresh schema initialization](#fresh-schema-initialization)
- [Building API and discovery contract](#building-api-and-discovery-contract)
- [Building creation and identity](#building-creation-and-identity)
- [Shell and site selection](#shell-and-site-selection)
- [Building dashboard and map](#building-dashboard-and-map)
- [Validation and acceptance](#validation-and-acceptance)
- [Implementation notes](#implementation-notes)

## Scope and dependencies

The [accounts delivery sequence](accounts-and-sign-in-spec.md#delivery-sequence) implements multiple buildings, membership authorization, building invitations and the building-aware dashboard. The shell presents a membership-filtered, searchable building list with optional map imagery, building actions, membership management and invitations.

Building Control owns buildings and their locations. Accounts owns users; the [building access contract](accounts-and-sign-in-spec.md#building-authorization-in-the-apis) governs the caller's membership, role, MFA and response behavior. With membership enabled, a fresh catalog starts empty and each creator becomes an owner transactionally.

## Multi-building prerequisite

The current [`control`](../../database/control/001_initial.sql) and [`telemetry`](../../database/telemetry/001_initial.sql) initial schemas support multiple buildings directly. They include paired optional WGS84 coordinates, building-scoped routes and telemetry keys, per-building simulator/runtime state, and the same-building constraints needed for designs, retired IDs, cleanup work, and controller snapshots. Building IDs are UUIDv7 values. The control and telemetry ERDs document the current schema.

- Building name and optional coordinate pair are separate from the design. Both coordinates are null or both present; latitude is in `[-90, 90]` and longitude in `[-180, 180]`. `(0, 0)` is valid.
- Controller IDs are unique only within a building. Telemetry rows and runtime state use `(building_id, controller_id)`, while MQTT topics include the building ID and preserve separate application credentials and topic ACLs.
- Simulator, current controller-retained-message cleanup, retired-ID, lease and Instrumentation revision tracking are scoped per building. The current controller cleanup queue handles removals from active designs.
- Users with `buildings:create` may create buildings using the trusted Accounts identity lookup; creator identity never comes from request data. Each creator becomes an owner under the Accounts specification.
- Instrumentation has a machine-only discovery endpoint returning building IDs only, protected by its `simulator:read` M2M permission. It never returns names, locations, roles or membership data. The poller discovers and isolates per-building snapshots even when MQTT is unavailable; failures remain visible in transport status.

### Runtime, leases and deployment limit

- `BuildingControl:MaxBuildings` is a positive deployment setting, defaults to `10`, and counts every persisted building. The configured value is the hard per-process runtime bound. Building Control fails startup if existing rows exceed it; it does not silently omit buildings. Creation serializes the limit check and insert in PostgreSQL and returns `409` (`urn:devices:problem:building-limit-reached`) without creating a row when the limit is reached.
- The runtime registry contains at most one independent simulator, design store/editor, controller map, design revision and cleanup worker state per building. A saved design has at most 10 floors, bounding the initial default of 10 buildings to at most 100 active controllers. Dynamic runtime registration occurs only after the building and its initial design commit.
- Building Control holds one non-pooled PostgreSQL advisory-lock connection per building. A database-generated, unique integer lease key is allocated per building and combined with the database OID for the advisory lock; no lossy hash of the building UUID is used. Each lease is probed at a bounded interval. A duplicate owner or loss of any lease is fail-stop for the Building Control process. The deployment runs one Building Control process for the catalog; multi-replica sharding/failover is not part of this phase.
- The registry and MQTT work queues are bounded by the configured building maximum, the 10-floor design bound and a fixed queue capacity. Instrumentation discovers IDs periodically and polls snapshots with bounded concurrency, so a failed or slow building cannot create unbounded work. Buildings are not deletable in phase 6, so registry size cannot silently grow and later shrink around the configured limit.

```mermaid
flowchart LR
  Catalog[("Building catalog<br/>PostgreSQL")] --> Registry["Building Control<br/>bounded runtime registry"]
  Registry --> Lease["One advisory lease<br/>per building"]
  Registry --> Simulator["Isolated simulator,<br/>design and cleanup state"]
  Simulator --> Topics["Building-scoped MQTT"]
  Topics --> Store["Instrumentation<br/>per-building stores"]
  Discovery["M2M ID-only discovery"] --> Poller["Bounded snapshot poller"]
  Poller --> Simulator
  Store --> Browser["Building-scoped APIs"]
  Selector["Shell building selector"] --> Sites["Site links with buildingId"]
```

### Fresh schema initialization

Multi-building, audit, location and scoped-key structures are defined in the current `001_initial.sql` scripts.

- Compose runs separate one-shot control and telemetry initializers with their respective schema-owner credentials. A fresh control schema initializes at version 3; telemetry initializes at version 1. The control catalog starts empty; a new building receives its initial design and owner membership in one transaction.
- Each runtime API receives only its least-privilege app role. Startup verifies the expected schema version and required objects; it does not apply DDL, change version markers, backfill old rows, reset data, or fall back to SQLite.
- The control initializer does not upgrade existing schemas. A non-empty unversioned schema, unsupported marker, missing table, older schema or incomplete seed fails explicitly and leaves existing data unchanged.
- MQTT topics use `buildings/{buildingId}/controllers/{controllerId}/telemetry` and `buildings/{buildingId}/controllers/{controllerId}/commands`; acknowledgements use `/commands/{commandId}/ack`. Subscribers accept only the current scoped shape. Unscoped HTTP routes and MQTT topics are not supported. The retained-message cleanup queue handles active-design controller removals.
- Before any intentional local data reset, back up PostgreSQL and broker data and explicitly select the intended isolated volume/project. Normal startup never drops user data.

### Building API and discovery contract

The public browser prefixes remain `/api/building-control/*` and `/api/instrumentation/*`; the gateway removes those prefixes and forwards the listed API-local routes. Every building-scoped route requires a valid UUID `buildingId`, and a nonexistent ID returns `404`.

Building Control replaces its unscoped routes as follows:

| Phase-6 API-local route | Permission | Purpose |
|---|---|---|
| `GET /api/buildings` | Authenticated user with a trusted account ID | Membership-filtered IDs, names, locations, roles, active-design `floorCount` and `detailsRevision` values for the shell; rejects machine tokens. |
| `GET /api/buildings/{buildingId}` | Viewer | Authorized building name, optional coordinates and `detailsRevision`. |
| `POST /api/buildings` | `buildings:create` | Creates a building with its initial design; the creator comes from the authenticated identity lookup, never request JSON. Returns the created details and `detailsRevision`. |
| `PUT /api/buildings/{buildingId}` | Editor + MFA | Updates the building name and optional coordinate pair using the current `detailsRevision`; a stale revision returns `409` (`urn:devices:problem:building-details-conflict`). |
| `POST /api/buildings/{buildingId}/details/reconcile` | Editor + MFA | Fences a pending update with the supplied revision and returns current details for review. |
| `GET /api/buildings/discovery` | Machine `simulator:read` | Instrumentation discovery; returns building IDs only. |
| `GET /api/buildings/{buildingId}/controller-snapshot` | Machine `simulator:read` | Revisioned machine-poll snapshot. This is the only machine-readable building-scoped API route. |
| `GET /api/buildings/{buildingId}/controllers`, `/controllers/{controllerId}`, `/building-view`, `/building-design-status`, `/capabilities`, `/status` | Viewer | Existing user-facing controller, view, capability and status reads, isolated to one building. |
| `GET /api/buildings/{buildingId}/building-editor`, `/building-editor/default-design` | Editor | Read-only editor snapshot and template reads, isolated to one building; no save reconciliation. |
| `POST /api/buildings/{buildingId}/building-editor/save`, `/reconcile`, `/retry`, `/retry-cleanup` | Editor + MFA | Revision-checked editor actions and uncertain-save reconciliation. |
| `POST /api/buildings/{buildingId}/rooms/{roomId}/sensor/trigger`, `/sensor/reset` | Operator | Existing room mutations, isolated to one building. |
| `POST /api/buildings/{buildingId}/devices/{deviceId}/faults`, `DELETE /devices/{deviceId}/faults/{faultId}`, `POST /scenarios/reset`, `/scenarios/occupancy` | Operator | Existing fault and scenario mutations, isolated to one building. |

Instrumentation replaces `/api/telemetry`, `/api/telemetry/{controllerId}`, `/api/events` and `/api/status` with `GET /api/buildings/{buildingId}/telemetry`, `/telemetry/{controllerId}`, `/events` and `/status`, all requiring at least the viewer building role. The authenticated poller uses only `GET /api/buildings/discovery` and the explicitly enumerated Building Control `GET /api/buildings/{buildingId}/controller-snapshot`. Machine tokens are denied every other user-facing, mutation and editor endpoint. The old unscoped API routes return `404`; there is no fallback to `/api/controllers`.

### Building creation and identity

- `POST /api/buildings` accepts only a nonblank name and an optional complete WGS84 coordinate pair. It rejects partial, non-finite or out-of-range values. The caller needs the global `buildings:create` permission and becomes an owner of the created building.
- Before writing, Building Control calls the trusted internal Accounts API `GET /api/accounts/me`, forwarding the already validated user bearer token, and uses the returned local `userId` as `created_by_user_id`. `Accounts:BaseUrl` requires HTTPS except in Development or Testing, and redirects are not followed. The caller cannot supply this value. Machine tokens, missing/inactive identities, Accounts failures and invalid responses fail closed before any building is persisted.
- The building, owner membership, a UUIDv7 saved/active design, the initial edit revision and a building-targeted audit event are inserted in one transaction. The design has one empty floor, one controller and a 20 × 20 m footprint; existing designs are unchanged. The per-deployment limit is checked under the same catalog serialization lock. The new runtime and lease are registered only after commit, independently of request cancellation; a runtime registration failure is surfaced and the host fails closed rather than returning a usable-looking building. Registration enqueues initial retained controller telemetry without waiting for MQTT.
- `GET /api/buildings` exposes ID, name, optional coordinates, details revision, role and active-design floor count only for buildings where the signed-in user is a member. It rejects M2M tokens. The machine-only discovery route is separate and returns IDs only.
- A fresh catalog has no seeded building. Phase-6 development data is not automatically migrated or backfilled; an operator requiring that data must plan a separate, reviewed migration.

### Shell and site selection

- The signed-in shell loads the membership-filtered building list using the authenticated API and shows one labeled, keyboard-operable selector. It defaults to the first building in stable name/UUID order to preserve the existing one-building flow; a valid `buildingId` URL query takes precedence. Selecting another building updates the query string so back/forward navigation and reload preserve the choice.
- Catalog and selected-building detail loads use bounded timeouts and offer retry. Creation remains disabled until the catalog has loaded. If a creation result is uncertain, the shell requires a catalog refresh and asks the user to check the list rather than automatically repeating the request. This refresh does not fence the original creation; an absent entry does not prove the original request cannot still complete, so a safe retry cannot be guaranteed.
- A confirmed creation opens the new building's design editor directly. Existing navigation guards still protect other drafts or pending operations; if navigation is blocked or declined, the dashboard confirms creation and offers an editor link without repeating the request.
- Before sending a details save, the shell records its revision in browser storage so an unresolved attempt remains visible after a reload and in other tabs of the same browser. If the outcome is unresolved, saving is disabled for that building until an editor or owner checks its current details. The check atomically fences each pending revision on the server before returning current values; any late write with a fenced revision is rejected. Checking replaces an open draft with the returned values and revision for review; a failed check leaves saving disabled. On conflict, the draft remains visible and the user must check and review the current details before retrying. Browser storage and secure-context cryptography must be available; clearing site data removes pending recovery markers.
- Building Control and Instrumentation links are available for authorized building members and carry the selected UUID as `?buildingId=...`. Both sites use that ID for every building-scoped API request and display the selected building name with a link back to the shell; server-side membership checks remain authoritative. They do not silently substitute another building when the ID is absent, malformed or no longer in the list; they show a clear selection/recovery state.
- The shell includes membership and invitation controls; building roles and the existing global permissions govern available actions. The map is optional, and the details form edits a building's name and optional coordinates separately from its existing design editor.

```mermaid
flowchart LR
  read["Read details and revision"] --> draft["Edit draft"]
  draft --> pending["Record pending revision in browser storage"]
  pending --> save["Save with draft revision"]
  save --> compare{"Revision still current?"}
  compare -->|Yes| commit["Commit and advance revision"]
  compare -->|No| conflict["Keep draft; require check"]
  save -->|Outcome unknown| check["Fence revision and check details"]
  conflict --> check
  check --> draft
  classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
```

## Building dashboard and map

The shell displays buildings the user can access in a searchable list and a map panel. See the [static desktop and mobile UX concepts](../ux/building-dashboard/ux.md); they illustrate layout intent and are not screenshots.

The first-use map privacy choice is implemented in the current browser bundle. Component tests cover requiring a choice, provider-origin changes, remembered choices, list-only mode, cross-tab revocation, storage/configuration failures and recovery; browser checks exercise the deployed bundle with public OpenStreetMap imagery. These checks do not establish behavior for every external provider or a separately deployed environment. The existing [dashboard snapshot in the design evolution gallery](../ux/design-evolution.md#a-shared-building-workspace) shows imagery already rendered; it does not show whether a prior choice was made and is not evidence of the consent flow.

The [SPA shell and microsite integration](microsite-spa-spec.md) describes no-reload navigation between the separately built sites; validation remains in progress.

The [workspace UX refresh](microsite-spa-spec.md#proposed-workspace-ux-refresh) describes clearer list selection, direct design access and aligned grouped-coordinate forms; deployment and live-session validation remain open.

- The list is available alongside the map at desktop and narrow viewport sizes; the map panel can be expanded or hidden. Selecting a list item selects and centers that building and exposes its Building Control and Instrumentation links. Clicking a building marker opens Lighting Instrumentation directly for that UUID, using the same guarded SPA navigation as the links. Search filters list entries and markers; if the selection stops matching, its selection and actions are cleared. Clearing search restores the entries without automatically selecting one. Buildings without coordinates stay in the list and have no marker. The list remains the keyboard-operable path to every building action.
- **Add building** is shown only to callers with `buildings:create`. Editors and owners can open the existing design editor or use the separate **Edit details** form for the name and optional coordinates. When the map is ready, **Edit details** offers **Choose on map**: an explicit picking mode converts a map click to WGS84 coordinates, previews the unsaved location, and includes a direct keyboard action to switch to manual coordinate entry. Picking only changes the draft; the user must still explicitly save. The dashboard's **Edit design** link opens the actual editor directly; an authorized role loads the read-only design snapshot without an intermediate confirmation or save reconciliation. Creation can omit coordinates, and the form accepts both coordinates or neither, within WGS84 bounds. The device's location is not requested. APIs enforce authorization; saving details or a design and other protected editor/owner mutations require verified MFA, and saving remains explicit.
- Before enabling details editing or loading the design editor, the dashboard checks `/api/building-control/buildings/{buildingId}/capabilities` for the caller's role. `editorAllowed` is role-only; `editorMfaRequired` reports missing proof for protected editor mutations. Opening either form does not prompt for MFA. A protected save can trigger verification based on that capability check before the mutation is sent; independently, the API returns `403` with problem type `urn:devices:problem:mfa-required` if a request's validated access token lacks verified MFA. The Auth0-hosted popup refreshes same-account proof; the draft remains on the original page but is not persisted across reloads. The user must explicitly retry; verification never saves or replays a mutation. Building-scoped authorization accepts validated `amr: mfa` or exactly one true `https://devices.example/mfa_authenticated` claim, not `mfa_required` alone; the API enforces this independently.
- The building-list API requires a validated user `user_account_id`, rejects machine tokens, and returns only the caller's authorized buildings: ID, name, optional coordinate pair, details revision, role and active-design `floorCount`. The map uses this authorized response for markers, without per-building editor requests. Building-detail changes are audited persisted mutations.
- Building list, detail, create, update and reconciliation responses carry `detailsRevision` as a positive decimal string. A details update must send the revision used to prepare the draft; stale updates return `409` with type `urn:devices:problem:building-details-conflict`. To recover, the client explicitly submits the original revision to the reconciliation endpoint, which advances it if still current before returning details. The client must require review and an explicit retry rather than replaying an update against a newer revision.
- On the first visit in a browser, present the map privacy choice before showing the dashboard. Explain that loading third-party map tiles sends the user's IP address and request metadata to the tile provider, and provide **Load map** and **Use list only** buttons with icons. Do not request or display map imagery before an explicit choice. Remember the choice per browser for later visits: **Load map** permits imagery, while **Use list only** keeps imagery disabled. If a prior choice exists, open the dashboard in that mode.
- Provide **Map privacy** on the dashboard so the user can review the choice and change it later. Choosing **Use list only** after imagery has been enabled stops further map loading, but warn that tile requests already queued may still start or finish; stopping imagery cannot guarantee cancellation of those requests. Choosing **Load map** enables imagery. Explain the configured provider and link to its privacy policy or website. A map choice is scoped to the provider origin and is requested again if that origin changes; another tab's revocation stops the current map. If browser storage cannot retain a choice, explain that it applies only for the current visit and an older choice may apply later.
- CesiumJS is a 2D-first map. Its tile URL and linked attribution are supplied by map configuration. A selected building with valid coordinates is centered initially and when selection or coordinates change; otherwise the initial view fits located buildings.
- Selected buildings and a lone located building start at street/neighborhood scale using a 450-metre Cesium 2D camera height; multiple unselected locations are fitted together. Cesium's globe maximum screen-space error is `0.5`. Unchanged selection/location and same-account session revalidation preserve user-adjusted zoom. Markers are locally generated, illustrative building symbols with one visible storey for each active floor (1–10), not surveyed footprints or heights. The list provides the same floor count as text and identifies the selected item with a bold title and **Selected** badge. Unknown counts show an explicit unavailable state and a question-mark symbol, never an invented floor count. Marker activation respects pending-work and dirty-draft navigation guards; removed or suspended markers cannot navigate.
- Show the configured provider's linked attribution with imagery. Keep **Map privacy** available from the dashboard so the saved choice can be changed. Follow the [OpenStreetMap tile usage policy](https://operations.osmfoundation.org/policies/tiles/) when that provider is configured: preserve normal browser Referer and caching behavior, and do not bulk-download, prefetch or offer offline downloads. The service is best-effort and may block access without notice; the configured tile URL can be changed without a software update. See the [copyright and license](https://www.openstreetmap.org/copyright).
- If map configuration, tiles, WebGL or the provider are unavailable, the dashboard explains the failure and offers a retry; when imagery fails, the user can continue list-only. The searchable list, selection and navigation remain usable. The provider's actual network availability, data use and retention still require verification before deployment.
- The [OpenStreetMap Foundation privacy policy](https://osmfoundation.org/wiki/Privacy_Policy) describes collection of IP address, browser/device information, referring page and access time for service operation and aggregate analysis; service providers such as CDNs may also process data. The policy does not state a tile-log retention period; verify current retention before deployment rather than assuming one.
- The implementation shows loading, no buildings, no search matches, missing locations and errors. Pending invitations remain available on the dashboard, with their own retryable load failure. The selected building also exposes member management according to the user's role. Building-list status summaries use each authorized building's authenticated Instrumentation telemetry snapshot and transport status: show faulted and offline controller counts, with stale controller observations reported as offline by Instrumentation; wait visibly on an empty snapshot only when MQTT is connected, or when HTTP polling is available and this building's snapshot is current (an HTTP success for another building is not enough); and mark transport outages, missing/stale per-building snapshots, failed or invalid responses unavailable while retrying. Clearly mark access-denied responses without repeated polling. Healthy buildings show a compact **Operational** badge. Announce status changes after initial loading to screen readers. Never display illustrative status or telemetry values as live data.

## Validation and acceptance

- Test two buildings with the same controller ID and verify revisions, retired IDs and cleanup in one building cannot affect the other. Test fresh initialization, unsupported and unversioned schema failures without data changes, idempotent current initialization, and building creation's trusted creator lookup and deployment limit.
- Test machine discovery and polling of newly created buildings with MQTT unavailable, the discovery endpoint's ID-only response, no legacy-route fallback, and its authorization boundaries.
- Phase 7/8 implementation is present: fresh initialization has no buildings and creation commits its creator's owner membership. The dashboard links to central People and access for membership controls: every membership role retains self-leave, while only authorized owners manage other members and invitations. Global Users administration remains separately permission-gated.
- Current production bundles have browser coverage at `1440px` and `320px`, with workspace and keyboard-scroll checks also at `760px` and `762px`. This includes real public OpenStreetMap imagery and floor-aware marker navigation, matched workspace bounds, role-gated People controls, self-leave confirmation/recovery and save-time verification transitions. Account/API, telemetry and hosted-verification responses are synthetic fixtures, not proof of live Auth0, real telemetry or authenticated deployed flows; live MFA was confirmed separately by the application operator, but a later live sign-in had an unresolved final session-completion failure.
- Retain acceptance checks for authorized list and marker data, machine-token denial, role-gated actions, coordinate pairs and bounds including `(0, 0)`, selection synchronization when filtering out a selection and clearing search, a first-use choice before any imagery request, persistence and later changes to the browser-local choice, no tile requests in list-only mode, the queued-request warning when stopping imagery, attribution, map failure with a usable list, keyboard navigation, and desktop and narrow-mobile layouts.
- Acceptance remains that the dashboard provides a list and optional map of authorized buildings, supports both site links, and stays usable without map data; buildings without coordinates remain visible in the list. Invitation behavior is described in the [accounts specification](accounts-and-sign-in-spec.md#building-invitations).

## Implementation notes

- CesiumJS is used for the map. Reassess tile hosting if measured usage or availability exceeds the configured provider's policy or operational suitability. The current browser checks exercised public OpenStreetMap imagery; other providers and operational load/availability require their own validation.
- An optional public `MAPTILER_API_KEY` selects MapTiler Road, Satellite and Hybrid layers with a compact Layers panel; without it, the existing OpenStreetMap/custom tile configuration remains. Switching styles preserves map context. High-DPI Road and Hybrid tiles, device-resolution rendering and white marker halos improve clarity without adding 3D; photographic detail remains limited by the source imagery. A single footer privacy trigger identifies the current provider; MapTiler mode links its privacy policy and does not request tiles or its logo before consent. See [map configuration](../technical/development-environment.md#map-tile-provider) for the public contract and deployment details. Live MapTiler imagery, origin restrictions and account quota require validation with an operator-provided key.

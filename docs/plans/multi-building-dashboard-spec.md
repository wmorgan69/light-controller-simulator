# Multi-building and dashboard specification

**Status: multi-building runtime, membership authorization and invitation UI are implemented; the map dashboard remains planned.** Real Auth0 and the current full Compose smoke test remain unverified. A fresh catalog starts empty, and building lists and actions use membership roles. Initializers do not reset existing data; incompatible schemas fail closed. Identity, building roles, membership and invitations are specified in [accounts and sign-in](accounts-and-sign-in-spec.md#building-access-phases-7-8). The map designs are [static UX concepts](../ux/building-dashboard/ux.md), not a working interface.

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

The [accounts delivery sequence](accounts-and-sign-in-spec.md#delivery-sequence) introduces multiple buildings, membership authorization and building invitations before the separate building-aware map dashboard. The shell currently provides a membership-filtered selector and invitation management, but no map.

Building Control owns buildings and their locations. Accounts owns users; the [building access contract](accounts-and-sign-in-spec.md#building-authorization-in-the-apis) governs the caller's membership, role, MFA and response behavior. Once membership is introduced, a fresh catalog starts empty and each creator becomes an owner transactionally.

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

- Compose runs separate one-shot control and telemetry initializers with their respective schema-owner credentials. Each script requires an empty schema and writes its durable current version marker (`1`). The control catalog starts empty; a new building receives its initial design and owner membership in one transaction.
- Each runtime API receives only its least-privilege app role. Startup verifies the expected schema version and required objects; it does not apply DDL, change version markers, backfill old rows, reset data, or fall back to SQLite.
- A non-empty unversioned schema, unsupported marker, missing table, legacy single-building version-1 shape or incomplete seed fails explicitly and leaves existing data unchanged. The initializer is not a general upgrade path. An operator who needs data from an older deployment must preserve it and plan a separate, reviewed migration or restore; do not make the application silently discard it.
- MQTT topics use `buildings/{buildingId}/controllers/{controllerId}/telemetry` and `buildings/{buildingId}/controllers/{controllerId}/commands`; acknowledgements use `/commands/{commandId}/ack`. Subscribers accept only the current scoped shape. Unscoped HTTP routes and MQTT topics are not supported. The retained-message cleanup queue handles active-design controller removals.
- Before any intentional local data reset, back up PostgreSQL and broker data and explicitly select the intended isolated volume/project. Normal startup never drops or rewrites user data. Future schema evolution can introduce explicit versioned migrations when a real upgrade requirement exists.

### Building API and discovery contract

The public browser prefixes remain `/api/building-control/*` and `/api/instrumentation/*`; the gateway removes those prefixes and forwards the listed API-local routes. Every building-scoped route requires a valid UUID `buildingId`, and a nonexistent ID returns `404`.

Building Control replaces its unscoped routes as follows:

| Phase-6 API-local route | Permission | Purpose |
|---|---|---|
| `GET /api/buildings` | Authenticated user with a trusted account ID | Membership-filtered IDs, names, locations and roles for the shell; rejects machine tokens. |
| `POST /api/buildings` | `buildings:create` | Creates a building with its initial design; the creator comes from the authenticated identity lookup, never request JSON. |
| `GET /api/buildings/discovery` | Machine `simulator:read` | Instrumentation discovery; returns building IDs only. |
| `GET /api/buildings/{buildingId}/controller-snapshot` | Machine `simulator:read` | Revisioned machine-poll snapshot. This is the only machine-readable building-scoped API route. |
| `GET /api/buildings/{buildingId}/controllers`, `/controllers/{controllerId}`, `/building-view`, `/building-design-status`, `/capabilities`, `/status` | Viewer | Existing user-facing controller, view, capability and status reads, isolated to one building. |
| `GET /api/buildings/{buildingId}/building-editor`, `/building-editor/default-design` | Editor + MFA | Existing editor reads, isolated to one building. |
| `POST /api/buildings/{buildingId}/building-editor/save`, `/reconcile`, `/retry`, `/retry-cleanup` | Editor + MFA | Revision-checked editor actions and uncertain-save reconciliation. |
| `POST /api/buildings/{buildingId}/rooms/{roomId}/sensor/trigger`, `/sensor/reset` | Operator | Existing room mutations, isolated to one building. |
| `POST /api/buildings/{buildingId}/devices/{deviceId}/faults`, `DELETE /devices/{deviceId}/faults/{faultId}`, `POST /scenarios/reset`, `/scenarios/occupancy` | Operator | Existing fault and scenario mutations, isolated to one building. |

Instrumentation replaces `/api/telemetry`, `/api/telemetry/{controllerId}`, `/api/events` and `/api/status` with `GET /api/buildings/{buildingId}/telemetry`, `/telemetry/{controllerId}`, `/events` and `/status`, all requiring at least the viewer building role. The authenticated poller uses only `GET /api/buildings/discovery` and the explicitly enumerated Building Control `GET /api/buildings/{buildingId}/controller-snapshot`. Machine tokens are denied every other user-facing, mutation and editor endpoint. The old unscoped API routes return `404`; there is no fallback to `/api/controllers`.

### Building creation and identity

- `POST /api/buildings` accepts only a nonblank name and an optional complete WGS84 coordinate pair. It rejects partial, non-finite or out-of-range values. The caller needs the global `buildings:create` permission and becomes an owner of the created building.
- Before writing, Building Control calls the trusted internal Accounts API `GET /api/accounts/me`, forwarding the already validated user bearer token, and uses the returned local `userId` as `created_by_user_id`. `Accounts:BaseUrl` requires HTTPS except in Development or Testing, and redirects are not followed. The caller cannot supply this value. Machine tokens, missing/inactive identities, Accounts failures and invalid responses fail closed before any building is persisted.
- The building, owner membership, a UUIDv7 saved/active design, the initial edit revision and a building-targeted audit event are inserted in one transaction. The per-deployment limit is checked under the same catalog serialization lock. The new runtime and lease are registered only after commit, independently of request cancellation; a runtime registration failure is surfaced and the host fails closed rather than returning a usable-looking building. Registration enqueues initial retained controller telemetry without waiting for MQTT.
- `GET /api/buildings` exposes ID, name, optional coordinates and role only for buildings where the signed-in user is a member. It rejects M2M tokens. The machine-only discovery route is separate and returns IDs only.
- A fresh catalog has no seeded building. Phase-6 development data is not automatically migrated or backfilled; an operator requiring that data must plan a separate, reviewed migration.

### Shell and site selection

- The signed-in shell loads the membership-filtered building list using the authenticated API and shows one labeled, keyboard-operable selector. It defaults to the first building in stable name/UUID order to preserve the existing one-building flow; a valid `buildingId` URL query takes precedence. Selecting another building updates the query string so back/forward navigation and reload preserve the choice.
- Catalog and selected-building detail loads use bounded timeouts and offer retry. Creation remains disabled until the catalog has loaded. If a creation result is uncertain, the shell requires a catalog refresh and asks the user to check the list before trying again, rather than automatically repeating the creation request.
- Building Control and Instrumentation links remain individually gated by their existing global permissions and carry the selected UUID as `?buildingId=...`. Both sites use that ID for every building-scoped API request and display the selected building name with a link back to the shell. They do not silently substitute another building when the ID is absent, malformed or no longer in the list; they show a clear selection/recovery state.
- The shell includes membership and invitation controls; building roles and the existing global permissions govern available actions. The map and location editor are not yet implemented.

## Building dashboard and map

The shell selector lists buildings the user can access. The map concepts below remain proposed UX targets; see the [desktop and mobile designs](../ux/building-dashboard/ux.md).

- On desktop, show a map on the left and searchable buildings on the right. On mobile, show the list first with a map toggle. Selecting a list entry or marker selects the same building and exposes links to its two sites. Search filters markers as well as list entries; if the selected building no longer matches, clear its selection and actions. Clearing the search restores the full list and markers without automatically selecting a building. Map navigation is optional: all buildings and actions remain available through the keyboard-accessible list, including buildings without coordinates.
- Provide **Add building** only to callers with `buildings:create`. For editors and owners, offer **Edit design** in the existing editor and a separate **Edit details** action for name and optional coordinates. Locations are entered as latitude and longitude; do not request the user's device location. Creation works without coordinates. Authorization and MFA are enforced by the API, not the UI.
- The building-list API requires a validated user `user_account_id`, rejects machine tokens, and returns only the caller's authorized buildings: ID, name, optional coordinate pair and role. Use that response for markers. Apply authorization before returning coordinates, and audit building-detail changes as persisted mutations. Location inputs reject non-finite, partial and out-of-range values.
- **CesiumJS is selected** for a 2D-first view with a future 3D option. Assess its bundle size, accessibility and performance during implementation. The initial street map uses the OpenStreetMap Foundation's standard raster tiles at `https://tile.openstreetmap.org/{z}/{x}/{y}.png`.
- Follow the [OpenStreetMap tile usage policy](https://operations.osmfoundation.org/policies/tiles/): show visible linked attribution, preserve the browser's Referer and caching behavior, and do not bulk-download, prefetch or offer offline downloads. The service is best-effort and may block access without notice; allow its tile URL to be changed without a software update. See the [copyright and license](https://www.openstreetmap.org/copyright).
- Map tile requests can disclose the viewed geographic area and client IP to the provider; tile coverage and zoom can reveal approximate facility locations even when markers are rendered locally. Do not send building names, IDs, membership or exact coordinates to the provider. Before third-party imagery loads, provide a clear notice and user choice, including the list-only alternative. Document the provider's data use and retention before deployment. If tiles, WebGL or the provider are unavailable, explain and offer retry; the building list and navigation remain usable.
- The [OpenStreetMap Foundation privacy policy](https://osmfoundation.org/wiki/Privacy_Policy) describes collection of IP address, browser/device information, referring page and access time for service operation and aggregate analysis; service providers such as CDNs may also process data. The policy does not state a tile-log retention period; verify current retention before deployment rather than assuming one.
- Clearly show loading, no buildings, no search matches, missing locations and errors. Keep pending invitations discoverable on the dashboard after phase 8, including an independently retriable invitation-load failure. Do not display illustrative status or telemetry as live data.

## Validation and acceptance

- Test two buildings with the same controller ID and verify revisions, retired IDs and cleanup in one building cannot affect the other. Test fresh-only initialization, unsupported and unversioned schema failures without data changes, idempotent current initialization, and building creation's trusted creator lookup and deployment limit.
- Test machine discovery and polling of newly created buildings with MQTT unavailable, the discovery endpoint's ID-only response, no legacy-route fallback, and its authorization boundaries.
- For phase 7, verify fresh initialization has no buildings and creating a building also commits its creator's owner membership.
- Test authorized list and marker data, machine-token denial, role-gated actions, coordinate pairs and bounds including `(0, 0)`, selection synchronization including filtering out the selection and clearing the search, third-party imagery choice, map failure with a usable list, keyboard navigation, and desktop and narrow-mobile layouts.
- The planned dashboard should provide a list and map of authorized buildings, support both site links, and remain usable without map data; buildings without coordinates remain visible in the list. Phase 8 implemented invitation handling as described in the [accounts specification](accounts-and-sign-in-spec.md#building-invitations).

## Implementation notes

- The selected CesiumJS dependency has not yet been added. Reassess tile hosting if usage or availability exceeds the public OpenStreetMap service's policy or operational suitability.

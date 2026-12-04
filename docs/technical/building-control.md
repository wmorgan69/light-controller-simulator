# Building Control

## Table of contents

- [Purpose](#purpose)
- [Design](#design)
- [Building model](#building-model)
- [Runtime architecture](#runtime-architecture)
- [User interactions](#user-interactions)
- [HTTP API](#http-api)
- [Building editor](#building-editor)
- [MQTT protocol](#mqtt-protocol)
- [Persistence and backup](#persistence-and-backup)
- [Source tree](#source-tree)
- [Configuration](#configuration)
- [Running and testing](#running-and-testing)

## Purpose

Building Control provides simulated device state that can be changed through HTTP or MQTT. A fresh building catalog starts empty; new buildings start with one empty floor and a controller in a 20 × 20 m footprint. The creator is taken to the editor, where they can design the building or choose the four-floor template. The shell-hosted site shows the selected building name above **Building Control · Simulated connection**; this identifies the configured connector, not its health or MQTT transport status. It uses an in-process simulator connector; it does not connect to physical devices. It remains intended for local use, IoT protocol experiments, and testing the separate instrumentation dashboard.

## Design

The application separates:

- **Device state** - controllers, rooms, sensors, light strips, presence, faults, and revisions.
- **HTTP control** - browser-visible commands and state inspection.
- **MQTT telemetry** - retained state snapshots, non-retained controller heartbeats and command acknowledgements.
- **3D presentation** - local Three.js scene with floor and room selection.

The [building editor technical guide](building-editor.md) covers operation and implementation; the [specification](../plans/building-editor-spec.md) describes the design and remaining gaps.

![Design flow: the browser UI calls HTTP endpoints, which use connector contracts to access simulated device state; state is returned over HTTP and published through optional MQTT to the instrumentation subscriber.](../assets/diagrams/building-control-design.svg)

## Building model

![Building model: the building has four floors; Floor 1 contains a controller, Open Workspace with six strips, and Reception Office and Support Office with one strip each.](../assets/diagrams/building-control-model.svg)

The optional four-floor design template has one controller per floor and one sensor per room:

- 4 controllers
- 9 rooms and 9 presence sensors
- 37 light strips
- Floor 1: Open Workspace with 6 strips in two rows of three; Reception Office and Support Office with one strip each
- Floor 2: Boardroom with 8 strips in two rows of four; Meeting Office with one strip
- Floor 3: Collaboration Space with 6 strips in two rows of three; Project Office and Focus Office with one strip each
- Floor 4: The Forum with 12 strips in two rows of six

![Floor layouts and named rooms on all four floors, with their light-strip counts.](../assets/diagrams/building-control-floors.svg)

The original template's stable IDs are created in [Ids.cs](../../src/shared/Devices.Contracts/Ids.cs):

- Controller: `controller-floor-{n}`
- Room: `floor-{n}-{room}`
- Sensor: `sensor-floor-{n}-{room}`
- Light: `light-floor-{n}-{room}-{index}`

The template preserves these existing IDs, names and strips. Room state carries an explicit `sensorId`; older state without it uses the legacy ID derived from floor and room key. Edited designs can use other stable IDs. IDs removed from a saved design are retired and cannot be reused. Runtime presence, faults and lights are in memory, not persisted across simulator restart.

Room names are display names in HTTP and MQTT state; seeded IDs retain their existing `main`, `office-a` and `office-b` keys. Stored telemetry history may show previous names.
The model's English room names are embedded from [RoomNames.resx](../../src/shared/Devices.Contracts/RoomNames.resx). They are independent of the server's UI culture so the shared HTTP and MQTT state remains consistent.

## Runtime architecture

![Runtime architecture: browser commands update the simulator through HTTP, which returns revised controller state. State publication is queued for MQTT and reaches the instrumentation subscriber through the broker.](../assets/diagrams/building-control-runtime.svg)

![Connector boundary: Building Control reads and activates designs through the building device connector contract, uses simulation controls through the simulated connector contract, and resolves both to the same in-process simulator connector.](../assets/diagrams/simulated-device-connector.svg)

The web project depends on `IBuildingDeviceConnector` for reads and design activation, and on `ISimulatedDeviceConnector` for simulated sensor, fault, scenario and MQTT commands. Dependency injection resolves both interfaces to one `BuildingSimulator` in the separate `Devices.Connectors.Simulation` project, so reads, activation, mutations and MQTT share the same state. The [connector guide](simulated-device-connector.md) describes the boundary and its limitations. The simulator-specific operations are not a physical-device contract; real connectors, production identity, durable device state and cloud IoT integration remain unimplemented.

Building Control loads one independent runtime for each catalog building. `BuildingControl:MaxBuildings` bounds the process and defaults to 10; startup fails if the catalog exceeds the configured limit. Each building has its own simulator, design store/editor, controller identities, revisions, cleanup state and PostgreSQL advisory lease. Instrumentation discovers IDs through a restricted machine endpoint and the shell carries the selected building ID into each site.

## User interactions

The Building list sits beside the 3D view on desktop; on narrow screens, **Floors & scenarios** opens a drawer with the same floor and scenario controls. Selecting a floor closes the drawer. It shows each floor's controller status, occupied-room count, and the current selection, with scenario controls below the floors. An icon marks faulted controllers, and the occupancy count reflects room presence. The controller view refreshes every five seconds as well as after local mutations.
On narrow screens the camera widens its view to keep the floor visible; on wider screens the selected-floor view is slightly farther out. The preset updates across the breakpoint unless the camera has been moved manually.

Choose a building from the signed-in shell selector before opening either site. The list includes only buildings where the user is a member. The selected UUID is carried in the `buildingId` query parameter and scopes every site API call. If the ID is missing, malformed or no longer available, the site asks the user to return to the shell rather than silently switching buildings.

![Navigation flow: the Building floor list selects either a floor and its main room or the full building overview. Selecting a floor in the overview opens that floor; selecting a room opens its controls.](../assets/diagrams/building-control-navigation.svg)

- **Floor selection** displays only the chosen floor in the 3D view, opens its main room where present (otherwise the first room), and moves the camera to that floor. Selecting the same floor again resets its camera without changing the selected room. The Building list and live status table retain the other floors' status.
- **Startup** selects Floor 3's Collaboration Space and uses the selected-floor camera for the baseline design; an edited design may not have that floor or room.
- **All floors** clears the floor selection, restores detailed floors and normal spacing, and restores the complete-building camera.
- **Building geometry** uses the active design's dimensions, rooms, doors, fixtures and controllers at every revision. New buildings use an empty 20 × 20 m footprint; the optional four-floor template uses a 10 × 8 m layout approximating the original scene on the grid. Existing designs retain their saved dimensions and coordinates.
- **Architecture and access** include illustrative pillars, stairs, landings and walkways. Legacy null or absent access arrays are generated relative to the design footprint in memory; empty arrays remove the corresponding objects. Floor slabs, landings, walkways, floor labels, room walls and doors select their associated floor or room. The scene remains illustrative and does not guarantee routes from interior doors.
- **Sensors** normally sit just below the illustrative ceiling at the end of their wiring connection. Sensor routes use separate offsets from light routes and each other; office sensors are also positioned apart from the light strips. When edited rooms share a sensor position, the 3D view separates the markers toward their room interiors and raises them above the ceiling and lights without changing the saved positions. Sensors without presence or a fault are white, sensors detecting presence are green, and faulted sensors are red and pulse even when their room is not selected; with reduced motion enabled they remain steadily red. A faulted sensor's route is red and dashed instead of blue, indicating the sensor fault rather than a faulty wire. Selected rooms have light outlines rather than sensor-wire-colored walls. A sensor fault does not turn the room's walls or floor red; active fault rows identify their targets in text.
- **Room illumination** warms its floor and walls in proportion to its working lights and shows soft, illustrative rays widening downward from each working strip toward the floor. These effects and the live-status light counts exclude faulted strips, rather than assuming presence always means lights are on; the effects are not ray tracing.
- **Room selection** is available by clicking or tapping a room in the 3D view, as indicated in the view's interaction help.
- **Wiring** automatically connects the selected floor's controller to its sensors and light strips in an illustrative overlay. Sensor routes are offset from light routes to keep them distinct. No wiring is shown in All floors view. A key in the 3D view identifies blue wiring as sensors and yellow wiring as lights; the routes are not actual cable layouts.
- **Room inspector** controls presence and sensor-fault state for the selected room only. A floor remains faulted while any fault on its controller remains active.
- **Reset building** clears presence, triggered state, lights, and faults.
- **Occupancy demo** randomly selects 1–2 rooms per floor, capped at the number of rooms on that floor, and turns on their current strips. Scenario controls are disabled and announce progress while a scenario is running. The UI applies the resulting controller snapshot returned by the mutation endpoint.
- **Accessible controls** and the keyboard-accessible Building list provide floor selection, selected-room trigger and reset actions, and fault injection and clearing without 3D hit testing. Choosing All floors restores the overview.
- **Refresh status** reports when a controller refresh fails while retaining the last successful controller snapshot; a transport-status failure is reported separately and does not prevent the building view from loading.
- **Building status** summarizes activation and flags pending or failed controller cleanup. Expand its details for saved and running revisions and cleanup counts; these counts describe controller cleanup, not unsaved editor changes.
- **3D view failure** reports renderer or scene errors and offers a retry. The live status panel's accessible controls remain available for floor selection, sensor actions, and fault management when WebGL is unavailable.

The browser UI is a strict TypeScript React application using Material UI. The shell loads `/building-control/dist/microsite.js`; `microsite.tsx` mounts the app inside the shared building-selection boundary and routes its browser API calls through `/api/building-control/`. `main.tsx` and `wwwroot/index.html` remain the standalone page entry points. `SimulatorApp.tsx` owns page state and controls, `BuildingEditor.tsx` implements the editor interface, and `SceneCanvas.tsx` owns the Three.js renderer and disposes its resources on unmount. The editor, access, localization, view-model, geometry and scene helpers are TypeScript modules under `frontend/`. The renderer, OrbitControls and geometry helpers use the same locally bundled Three.js package, without a CDN. The [SPA shell guide](spa-shell.md) describes the shell/microsite boundary. The [frontend build and test commands](../README.md#frontend-build-and-tests) cover local setup; Docker builds the sites before publishing the APIs and gateway.

Build the React bundle rather than loading TypeScript source files directly.

Before the app mounts, the page displays an initialization message with reload guidance; a separate message explains that JavaScript is required when scripting is disabled.

Browser interface text is in [localization.en.ts](../../src/building-control/ui/frontend/shared/localization.en.ts); shared account text is in the [shared resource](../../src/shared/frontend/localization.en.ts). React components use these resources directly; the HTML title retains an English fallback. Only English is provided; there is no language selector or automatic culture negotiation.

![Access flow: a room connects through an open doorway and rear walkway to a stair landing and the adjacent floor.](../assets/diagrams/building-control-access.svg)

## HTTP API

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/api/buildings` | List the signed-in user's buildings, including IDs, names, locations, roles and active-design `floorCount`; machine tokens are denied. |
| `GET` | `/api/buildings/{buildingId}` | Get one accessible building's ID, name and optional location. |
| `PUT` | `/api/buildings/{buildingId}` | Update name and optional paired coordinates; requires editor or owner membership and MFA. |
| `GET` | `/api/buildings/{buildingId}/access` | Get the caller's role for Instrumentation's access check. |
| `GET` / `PUT` / `DELETE` | `/api/buildings/{buildingId}/members` and `/members/{userAccountId}` | Owner-only member listing, role changes and removal; owner MFA required. |
| `DELETE` | `/api/buildings/{buildingId}/membership` | Leave a building, unless the caller is its last owner. |
| `POST` | `/api/buildings/{buildingId}/membership/attempts/{attemptId}/reconcile` | Reconcile an attempt without replay; owners can check any attempt and members can check their own self-leave. |
| `POST` | `/api/membership-attempts/{buildingId}/{attemptId}/reconcile` | Reconcile the caller's own recorded self-leave after losing membership. |
| `GET` / `POST` / `DELETE` | `/api/buildings/{buildingId}/invitations` and `/invitations/{invitationId}` | Owner-only pending invitation listing, creation and revocation; owner MFA required. |
| `POST` | `/api/buildings/{buildingId}/invitations/attempts/{attemptId}/reconcile` | Owner-only, MFA-protected invitation attempt barrier; reports `completed` or `fenced` without replay. |
| `GET` / `POST` | `/api/invitations` and `/api/invitations/{invitationId}/accept` or `/decline` | List or respond to invitations for the caller's verified email; no prior membership required. |
| `POST` | `/api/buildings` | Create a building with optional paired WGS84 coordinates; requires `buildings:create`. Names containing NUL are rejected with `400`. Creator identity is resolved from the authenticated account, never the request body. |
| `GET` | `/api/buildings/discovery` | Machine-only, ID-only building discovery for the Instrumentation poller (`simulator:read`). |
| `GET` | `/api/buildings/{buildingId}/controller-snapshot` | Authoritative active design revision and controller membership; the only machine snapshot route. |
| `GET` | `/api/buildings/{buildingId}/controllers`, `/controllers/{controllerId}` | List controllers or get one controller. |
| `GET` | `/api/buildings/{buildingId}/building-view` | Active design and current controllers, returned together. |
| `GET` | `/api/buildings/{buildingId}/building-design-status` | Saved and running revisions, activation status, and cleanup counts. |
| `GET` | `/api/buildings/{buildingId}/capabilities` | Non-cached role and `mutationsAllowed`, role-only `editorAllowed`, `editorMfaRequired` and MFA-gated `ownerAllowed` flags for this request. |
| `GET` | `/api/buildings/{buildingId}/status` | MQTT and HTTP transport status. |
| `POST` | `/api/buildings/{buildingId}/rooms/{roomId}/sensor/trigger`, `/sensor/reset` | Trigger or reset a room sensor. |
| `POST` / `DELETE` | `/api/buildings/{buildingId}/devices/{deviceId}/faults` and `/faults/{faultId}` | Add or clear sensor, strip, or controller faults. |
| `POST` | `/api/buildings/{buildingId}/scenarios/reset`, `/scenarios/occupancy` | Reset the building or randomize 1–2 occupied rooms per floor. |

Simulator and editor routes are building-scoped; an unknown building or a building where the user is not a member returns `404`, except that former members may check their own recorded self-leave attempt through the recovery route. A member with an insufficient role receives `403`. These are API-local routes. Through the gateway, use `/api/building-control/` before each route (for example, `/api/building-control/buildings/{buildingId}/controllers`); browser calls use this prefix automatically. Direct API callers retain the `/api/*` paths. The API process does not serve the site files. There is no unscoped HTTP compatibility route or legacy polling fallback. See the [accounts and gateway guide](accounts-and-gateway.md) for browser sessions, access-token forwarding and MFA step-up.

The authorized building list derives `floorCount` from each building's active design in the same membership-filtered query. It does not expose an unactivated saved draft, add a denormalized database column, or load a separate editor snapshot per marker. The dashboard renders an illustrative building symbol with one storey per active floor; neither its footprint nor height represents surveyed geometry. A missing count from an older response is explicitly shown as unavailable, not guessed.

The owner-only `GET /api/buildings/{buildingId}/members` and `GET /api/buildings/{buildingId}/invitations` endpoints retain JSON array response bodies and include `X-Total-Count` on successful responses. The header is an invariant decimal integer counting all matching rows before pagination: members of that building, or its pending, unexpired invitations visible to the owner. Each count and page come from one PostgreSQL statement and snapshot, with the invitation filter evaluated once for both. The member listing also rechecks the caller's ownership in that statement: a caller demoted after middleware authorization receives `403`, and a caller whose membership disappeared receives `404`; neither receives member data or the count header. Empty lists return `[]` with `X-Total-Count: 0`; an offset past the end returns `[]` with the actual total. Pagination remains bounded: offset defaults to zero and is clamped to at least zero; limit defaults to 50 and is clamped to 1–100. Owner membership and MFA requirements remain unchanged, and denied requests do not receive the header. The invitee `GET /api/invitations` contract is unchanged.

Building detail updates accept `{ "name": "...", "latitude": null, "longitude": null, "detailsRevision": "1" }`; coordinates must both be absent or both be finite WGS84 values within latitude `[-90, 90]` and longitude `[-180, 180]`. Names are trimmed, nonblank, at most 200 characters and cannot contain NUL. The required positive decimal-string revision is supplied by building list, detail, creation and update responses. The update rechecks membership and the revision under the building lock, then persists the change, incremented revision and audit event in one transaction. A stale revision returns `409` with problem type `urn:devices:problem:building-details-conflict`; no update or audit is committed. If the commit outcome is uncertain, the API reports `503` and stops for recovery.

To settle an uncertain update, an editor or owner with MFA can call `POST /api/buildings/{buildingId}/details/reconcile` with `{ "detailsRevision": "1" }` from that attempt. Under the building lock, it advances the revision if still current, or leaves an already-advanced revision unchanged, and returns current details. A revision newer than the stored revision returns `409` without fencing. A late update with a fenced revision cannot take effect after reconciliation. The dashboard records pending revisions in browser storage before sending saves and invokes this action only when the user explicitly checks current details, replacing any open draft for review; it does not automatically retry the update. Markers contain a hash of the building ID, a random attempt ID and the revision, not draft details. Hashes are deterministic, not confidentiality or account isolation: other users or scripts sharing the origin can inspect them and test known building IDs. They survive reloads and tabs on the same origin, but clearing site data or switching browsers, devices or origins removes this safeguard.

Invitation creation accepts `{ "email": "...", "role": "viewer" }` (also `operator`, `editor` or `owner`) and returns `202` for both new and duplicate pending invitations without disclosing account existence. It returns `429` after 20 pending invitations per building or 50 new invitations per owner in 24 hours. Invitations expire after seven days. The user-scoped routes reject machine tokens and require trusted, verified email and local account ID claims; mismatched, expired, revoked or already answered invitations return `404`. Lists accept bounded `offset` and `limit` parameters. Acceptance and membership creation are transactional. Examples are in [`BuildingEditor.http`](../../src/building-control/api/Editor/BuildingEditor.http).

Owner creation and revocation may include an `X-Invitation-Attempt` UUID. The shell records an opaque building-scoped marker before dispatch; on an uncertain response, an authorized owner explicitly reconciles that UUID before another invitation mutation. Reconciliation serializes with the original operation, reporting whether it completed or was fenced. A delayed or repeated request with the same UUID cannot replay the operation. Attempt tombstones contain no invitation payload and must not be deleted; headerless legacy requests remain supported without this recovery guarantee. New attempts are limited to 200 per actor per rolling hour, 1,000 per building per rolling day, and 10,000 retained per building. Exhaustion returns HTTP 429 with `urn:devices:problem:invitation-attempt-limit`; permanent capacity exhaustion requires an operator-reviewed capacity increase. Existing attempts can still be reconciled at capacity, but a rejected check of an unknown attempt is not a fence.

Membership role changes, removals and self-leave may include an `X-Membership-Attempt` UUID. The shell records a marker before dispatch and requires an explicit check of an uncertain result before further membership changes in that browser. An owner can check any attempt; the initiating account can also check its own self-leave from the dashboard, including after the building disappears. A self-leave marker contains the building ID and a deterministic account hash, but no mutation payload. Browser storage and hashes are not confidentiality boundaries. Reconciliation reports `completed` or `fenced` without replay; a list refresh alone is not a fence. The scoped endpoint also allows a current member to check their own self-leave, while the former-member endpoint only checks a previously recorded self-leave by that caller. Owner operations and owner checks require MFA; an owner's self-leave also requires MFA. Membership tombstones contain no mutation payload, are permanent, and have separate limits of 200 per actor per rolling hour, 1,000 per building per rolling day and 10,000 retained per building. A new attempt or unknown check at capacity returns `429` with `urn:devices:problem:membership-attempt-limit` and is not fenced; existing attempts remain checkable. An operator-reviewed capacity increase is required at permanent exhaustion. Headerless legacy clients do not receive the recovery guarantee.

The snapshot is `{ "revision": number, "controllers": [...] }`. Instrumentation polls each discovered building, rejects stale revisions or changed membership at the same revision, persists per-building removed-controller tombstones, and retains event history. See [instrumentation persistence](building-instrumentation.md#persistence).

The read-only design status returns `savedRevision`, `runningRevision`, `activationStatus`, `pendingCleanup`, `failedCleanup`, and `completedCleanup`. The simulator header polls it every five seconds after each response and shows an unavailable state if the request fails. When the running revision changes, the simulator refreshes its building view and controls; a failed refresh is reported and retried on the next poll. This endpoint remains available when editor access is disabled.

The [manual HTTP examples](../../src/building-control/api/Editor/BuildingEditor.http) exercise these endpoints and the editor API. **The save example replaces design data**; use an isolated simulator database.

## Building editor

The editor offers an SVG plan and forms for building dimensions, floors, rooms, doors, controllers, sensors, lights and logical connections. Unsaved edits stay in the open browser session; the editor provides session undo/redo and JSON export, and can save, retry work or leave. Leaving with unsaved edits prompts for confirmation. A revision conflict stops writes; local edits can be exported or the current server state adopted.

The dashboard's **Edit design** action opens the editor directly after role access is confirmed. An authorized editor can inspect the saved design and work on a local draft without an MFA prompt. The live Building Control viewer shows the building context and sibling-site navigation; it does not display an Edit design action or a proactive MFA warning. Floor and scenario controls remain available through **Floors & scenarios** on narrow screens when the viewer is open. Opening the editor moves focus into it; exiting restores focus to the selected building heading. Opening the editor does not reconcile pending saves; recovery is explicit.

All API routes require a validated JWT except `/health/live`. User reads require at least the building's viewer role, simulator mutations require operator, and editor reads require editor role. Editor mutations and owner actions additionally require verified access-token MFA: `amr=mfa` or exactly one `https://devices.example/mfa_authenticated` claim equal to `true`; `mfa_required` alone is insufficient. A protected action without MFA returns `403` with problem type `urn:devices:problem:mfa-required`; the site offers interactive verification and the user must explicitly retry the action. Building detail updates and uncertain-update reconciliation are also MFA-protected. Building creation instead requires `buildings:create` and assigns the creator the owner role. The Instrumentation machine client uses `simulator:read` only for discovery and the controller snapshot; it cannot access user or mutation routes. Browser requests use the gateway's authenticated session, which forwards the access token; direct API callers must supply their own token. See the [accounts and sign-in specification](../plans/accounts-and-sign-in-spec.md#building-access-phases-7-8) and [development environment guide](development-environment.md#local-access-and-limitations).

**Deployment warning:** the gateway and each API independently enforce authentication and authorization; a localhost listener or the NGINX-to-gateway ingress credential does not grant API access. The gateway strips client-supplied authorization and forwarding headers before attaching the signed-in user's access token. NGINX also adds `Content-Security-Policy: frame-ancestors 'none'` and `X-Frame-Options: DENY` to both sites. The base Compose file publishes only NGINX on loopback; the optional local override also publishes PostgreSQL on `127.0.0.1:5432`. MQTT and application ports remain internal. MQTT uses separate control and telemetry credentials with topic ACLs. Development credentials are not production secret storage. Do not expose these services through tunnels, non-loopback bindings or another proxy.

| Method | Editor endpoint | Request / result |
|---|---|---|
| `GET` | `/api/buildings/{buildingId}/building-editor` | Saved `design`, `activeDesign`, `editRevision`, `activationStatus`, and `cleanup` |
| `GET` | `/api/buildings/{buildingId}/building-editor/default-design` | Read the seed template without changing the saved building |
| `POST` | `/api/buildings/{buildingId}/building-editor/save` | `{ "expectedRevision": n, "design": {...} }`; saves, attempts activation, returns state |
| `POST` | `/api/buildings/{buildingId}/building-editor/retry` | Retries activation |
| `POST` | `/api/buildings/{buildingId}/building-editor/retry-cleanup` | Requests cleanup retry, returns `202` |

JSON uses camelCase. Successful state responses include saved and active revisions separately. Save compares the client-observed `editRevision`; stale revisions return `409`. Invalid designs return `400` with `detail` and field-path `errors`. Access failures return `403`. Save can return success with `activationStatus` `failed` or `pending`; a saved design is not necessarily running. The editor refreshes status every 20 seconds. See the [editor specification](../plans/building-editor-spec.md#building-design-and-validation) for payload and geometry rules.

## MQTT protocol

The publisher uses `buildings/{buildingId}/controllers/{controllerId}/telemetry` for retained state telemetry. While connected, it also publishes a non-retained `heartbeat` for each simulated controller approximately every 10 seconds, even if its state has not changed. This reports simulator publication, not the reachability of a physical controller; instrumentation continues to use HTTP polling as a fallback.
Commands are received on `buildings/{buildingId}/controllers/{controllerId}/commands`; validly routed commands that are accepted or rejected return a non-retained acknowledgement on `buildings/{buildingId}/controllers/{controllerId}/commands/{commandId}/ack`.

![MQTT command flow: DeviceCommand reaches the command handler via the controller commands topic. The resulting state mutation produces an acknowledgement and controller telemetry.](../assets/diagrams/building-control-mqtt.svg)

Supported actions:

- `trigger`
- `reset`
- `add-fault`
- `clear-fault`

Topics include the building UUID, so equal controller IDs in different buildings remain isolated. The command contract includes stable command, controller, room, target, scope, description, and timestamp fields. The topic must have exactly the expected levels, and its building and controller IDs must match a registered runtime and the payload controller ID. Controller and command IDs must be nonblank, at most 128 characters, and each must fit one MQTT topic level without `+`, `#`, `/` or control characters. Malformed or mismatched topics and invalid IDs are rejected without publishing an acknowledgement. Once routing is valid, an invalid target or other command rejection produces a negative acknowledgement. Command IDs and timestamps are not tracked for replay protection, so repeated valid commands are processed independently. MQTT routing validation is not publisher authentication; broker access controls remain necessary.

After activation removes a controller, a persistent cleanup item causes an empty retained payload to be published to its building-scoped telemetry topic. Pending and failed work is retried while MQTT is connected, normally every five seconds, and is revision-fenced. HTTP mutations and saves do not wait for MQTT. Broker failure leaves cleanup outstanding; completion reflects a successful broker publish, not confirmation by every subscriber.

Creating a building schedules its current controller states for retained MQTT publication without waiting for the broker. A separate per-building retry tracks later changes independently of the bounded mutation queue and retries failed or stale publication. A pre-commit creation failure returns `503` without stopping the host; an uncertain catalog commit or a post-commit runtime failure stops the host for recovery. Lease acquisition and registration continue independently of client disconnect.

## Persistence and backup

The simulator stores buildings, memberships, invitations, invitation and membership attempt tombstones, the account-provisioning outbox, saved and active designs, design and details revisions, retired IDs, controller cleanup work, leases and audit events in the PostgreSQL `control` schema of the shared `devices` database. It connects with its separate `control_app` role; a one-shot initializer creates a fresh version-3 schema with an empty building catalog. Creating a building saves its initial design and creator's owner membership in one transaction. The initializer rejects older or incompatible schemas rather than migrating or resetting them. PostgreSQL 18 or later supplies UUIDv7 primary-key defaults; stable design entity and controller IDs are stored separately. Instrumentation uses the distinct `telemetry` schema and `telemetry_app` role; see the [instrumentation persistence guide](building-instrumentation.md#persistence) and [telemetry ERD](../../database/telemetry/erd.mmd).

Invitation creation and its provisioning request are committed together. A bounded worker runs every 30 seconds, expires up to 100 invitations, and processes up to 20 outbox entries per pass. It checks invitation state before calling Accounts using its dedicated `accounts:invite` client, retries failures up to ten times with backoff, and stores only sanitized failure codes. An exhausted request remains pending until its invitation is revoked or expires; an owner may revoke and reinvite. The Accounts endpoint preserves existing active and disabled accounts.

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
  Postgres("PostgreSQL entrypoint<br/>initial roles and schemas") --> Initializer("One-shot schema initializer<br/>control_migrator")
  Initializer -->|fresh DDL| Schema[("PostgreSQL control schema")]
  Initializer -->|completed successfully| Api("Building Control API<br/>control_app")
  Api -->|runtime read/write; schema_version read-only| Schema
  classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
```

The [initial schema](../../database/control/001_initial.sql) and [ERD](../../database/control/erd.mmd) support multiple buildings while retaining immutable design versions with same-building saved and active pointers. Older databases are not upgraded; see the [development guide](development-environment.md#postgresql-and-fresh-data). The registry holds at most `BuildingControl:MaxBuildings` runtimes (default 10); attempts to exceed the configured catalog limit return `409 Conflict`. Missing, partial, or unsupported schemas fail explicitly; initialization never upgrades or resets them.

Audit events record successful simulator mutations and editor saves, activation retries and cleanup retries. Simulator events use a bounded in-memory queue; queue overflow or exhausted write retries increment `auditEventsDropped`, exposed with the queue capacity from authenticated `/api/buildings/{buildingId}/status`. Shutdown drains the queue for a bounded interval and counts any remaining events as dropped. Editor save/activation state changes and their audit inserts share a PostgreSQL transaction, so an audit failure rolls back the edit. Runtime access to `control.audit_event` is append/read only; a bounded `SECURITY DEFINER` function deletes at most 1,000 records per call when older than 90 days. The retention worker processes at most 10 batches per run by default and retries after 60 seconds when it reaches that work budget or a batch fails; it waits 24 hours after catching up. `ControlAudit:RetentionMaxBatchesPerRun` (1–100, default 10) and `ControlAudit:RetentionRetrySeconds` (1–3600, default 60) configure the bounded work and retry delay. Audit reads are not exposed through the API.

Building-creation audit targets contain the new building UUID. Room and device mutation targets use `buildings/{buildingId}/rooms/{roomId}` or `buildings/{buildingId}/devices/{deviceId}`, with the entity ID URI-escaped.

Building Control validates `Accounts:BaseUrl` at startup because identity lookup forwards the user's bearer token. HTTPS with normal certificate validation is required outside `Development` and `Testing`; those two environments permit HTTP only for isolated local development and tests. The documented local Compose setup uses Development HTTP on its isolated network. Identity lookup never follows redirects. It allows up to 100 seconds for response headers and a separate 100 seconds to read the response body; a timeout is reported as an Accounts dependency failure.

This PostgreSQL-only environment does not import, migrate, or delete existing SQLite databases or volumes. Older SQLite files remain untouched but are not read by the current applications. Applications reject incomplete or incompatible PostgreSQL schemas instead of creating an empty SQLite database. See the [development environment guide](development-environment.md#postgresql-and-fresh-data) for initialization and [backup and restore](development-environment.md#backup-and-restore).

Building Control holds a PostgreSQL advisory owner lease on a dedicated connection and monitors it. If that connection fails, the process stops rather than continuing as an owner. This is fail-stop single-instance protection, not distributed fencing or high availability.

Save transactionally stores the saved design. Activation is separate: retained device IDs preserve compatible in-memory state, removed devices are dropped, and removed-controller cleanup is queued only when activation succeeds. On startup the last active design is restored, then a different saved revision is retried; a failed retry leaves the old active design. Activation failure status is recomputed by the startup attempt, rather than stored as a durable failure record. After a runtime activation failure, use the editor retry action or restart; there is no separate periodic activation retry. Cleanup state is durable and retried asynchronously.

Automatic backups are not configured. Back up the entire `devices` database, not just `control`, so designs and revisions are recovered consistently with telemetry membership and tombstones. The [backup and restore procedure](development-environment.md#backup-and-restore) was exercised against a disposable Kiri Compose stack; validate your own backups and recovery process. A backup does not restore in-memory presence, faults or lighting state, nor MQTT retained messages.

## Source tree

```text
src/shared/Devices.Contracts/
  BuildingDesign.cs          design records, validation, baseline seed
  BuildingDeviceConnector.cs connector contracts and shared results
src/shared/Devices.Connectors.Simulation/
  BuildingSimulator.cs       simulation state and mutations
  BuildingSimulator.Design.cs active design reconciliation
src/building-control/api/
  Devices.BuildingControl.Web.csproj  API-only process (assembly: Devices.BuildingControl.Api)
  Program.cs                 API setup and HTTP endpoints
  Building/
    BuildingDesignStore.cs   schema verification, design persistence and cleanup
    BuildingCatalogStore.cs  building catalog and bounded creation
    BuildingMembershipStore.cs membership lookup and audited role changes
    BuildingMembershipEndpoints.cs member management and leave routes
    BuildingInvitationStore.cs invitation and provisioning transactions
    BuildingInvitationEndpoints.cs owner and invitee invitation routes
    BuildingInvitationWorker.cs bounded expiry and account provisioning
    AccountInvitationClient.cs dedicated Accounts invitation client
    BuildingRuntimeRegistry.cs per-building simulators, stores and editors
    BuildingControlOwnerLease.cs per-building PostgreSQL lease monitor
    BuildingEditorStartupService.cs editor-store initialization
  Editor/
    BuildingEditorService.cs editor operations and activation
    BuildingEditor.http      manual HTTP examples (writes replace data)
  Mqtt/
    ControllerCleanupProcessor.cs revision-fenced cleanup processing
    MqttCommandRouting.cs    command topic and ID validation
    MqttTelemetryPublisher.cs telemetry publishing and commands
    HeartbeatScheduler.cs periodic simulated-controller heartbeat scheduling
  Security/
    SimulatorCapabilities.cs permission-based capability endpoint
  Audit/
    ControlAuditEvent.cs             actor and action metadata
    ControlAuditEventQueue.cs        bounded event queue and drop count
    ControlAuditRetentionWorker.cs   bounded 90-day retention
    ControlAuditEventStore.cs        PostgreSQL audit persistence
  appsettings.json
  Properties/launchSettings.json
src/building-control/ui/
  wwwroot/      site input; bundled and served separately by Devices.Gateway
  frontend/
    editor/              building editor component, types, validation and session state
    scene/               Three.js scene, access geometry, floor views and fixture helpers
    shared/              UI models, English localization and mutation-access checks
    main.tsx             standalone React entry point
    microsite.tsx        shell-hosted React mount
    SimulatorApp.tsx     simulator state, controls and status UI
    simulator.css        simulator and editor responsive styles
```

Shared contracts and IDs are in [Devices.Contracts](../../src/shared/Devices.Contracts/).

## Configuration

Building Control runtime requires `ConnectionStrings:Control`, `Security:Authority`, `Security:Audience`, `Accounts:BaseUrl`, `Auth0:Domain`, `Auth0:BuildingInvitationClientId` and `Auth0:BuildingInvitationClientSecret`; Compose supplies only the runtime database credential to `simulator-api`. The separate one-shot initializer requires `ConnectionStrings:ControlInitialization` and the `control_migrator` role. Instrumentation initialization similarly uses `ConnectionStrings:TelemetryInitialization` and `telemetry_migrator`; each API receives only its runtime role. `BuildingControl:MaxBuildings` defaults to 10 and is the hard runtime/catalog limit. Building creation also requires the trusted Accounts identity lookup configuration. Instrumentation additionally requires its Auth0 M2M client ID and secret for simulator discovery and polling, and `Telemetry:MaxBuildings` defaults to 10. MQTT status is exposed at `/api/buildings/{buildingId}/status` or gateway path `/api/building-control/buildings/{buildingId}/status`. Never commit connection strings or credentials. Direct-host API runs require a separately reachable PostgreSQL database with the current schemas initialized; see the [development environment guide](development-environment.md#direct-host-limitations).

MQTT requires TLS and `Mqtt:CaCertificatePath`; the default port is 8883. `Mqtt:Host` must match the broker certificate. Missing or untrusted certificates and hostname failures appear as MQTT TLS unavailable without blocking HTTP control. See the [local TLS setup](development-environment.md#local-access-and-limitations).

## Running and testing

From the repository root, build the local browser assets before running the gateway directly; the Dockerfile does this automatically:

```powershell
npm ci
npm run build
```

`npm run build` starts with strict TypeScript typechecking. See the [frontend test commands](../README.md#frontend-build-and-tests) for Node-based browser tests.

```powershell
dotnet run --project src\building-control\api\Devices.BuildingControl.Web.csproj --urls http://localhost:5080
dotnet test tests\building-control\api\Devices.Simulator.Tests\Devices.Simulator.Tests.csproj
node --import tsx --test tests\building-control\ui\building-access.test.ts tests\building-control\ui\placeable-access.test.ts tests\building-control\ui\wiring-routes.test.ts tests\building-control\ui\floor-view.test.ts tests\building-control\ui\room-state.test.ts tests\shared\record-demo.test.mjs tests\building-control\ui\localization-en.test.ts tests\building-control\ui\building-design-view.test.ts tests\building-control\ui\building-editor.test.ts tests\building-control\ui\building-editor-ui.test.ts tests\building-control\ui\simulator-react-model.test.ts
```

The simulator view-logic tests require Node.js.

The direct `dotnet run` command starts the API only and requires `ConnectionStrings:Control` to be configured first; it does not serve the browser site. Direct-host editor API access is limited to loopback Development. Use the [Compose development environment](development-environment.md) to browse the site and API through the gateway.

PostgreSQL-backed simulator tests require `DEVICES_TEST_CONTROL_CONNECTION` (`control_app`) and `DEVICES_TEST_CONTROL_INITIALIZATION_CONNECTION` (`control_migrator`), plus `DEVICES_TEST_TELEMETRY_CONNECTION` (`telemetry_app`) and `DEVICES_TEST_TELEMETRY_INITIALIZATION_CONNECTION` (`telemetry_migrator`) for tests that exercise telemetry. Use the same dedicated database named `devices_control_test_*`; test guards reject other database names. These are separate from the development `.env` and must never target a shared or existing development database.

The simulator test suite includes broker-backed integration tests of TLS validation, simulator publication, instrumentation ingestion, snapshot reconciliation and retained-message cleanup. They use an isolated TLS-only anonymous Mosquitto container bound to a dynamic loopback port and skip if Docker or a locally cached `eclipse-mosquitto:2` image is unavailable. To make the image available and run those tests from the repository root:

```powershell
docker pull eclipse-mosquitto:2
dotnet test tests\building-control\api\Devices.Simulator.Tests\Devices.Simulator.Tests.csproj --filter "FullyQualifiedName~MqttEndToEndTests"
```

The publication test invokes the simulator and instrumentation components in-process, applies the snapshot directly and verifies disconnected status; it does not exercise HTTP polling or process restarts. The anonymous broker is only for the isolated test, not deployment.

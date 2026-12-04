# Building editor specification

**Status: implemented, with limitations below.** This describes current behavior.

## Table of contents

- [Purpose and scope](#purpose-and-scope)
- [Current workflow](#current-workflow)
- [Building design and validation](#building-design-and-validation)
- [Persistence and runtime integration](#persistence-and-runtime-integration)
  - [Current control schema](#current-control-schema)
- [Access and API](#access-and-api)
- [Failure and conflict handling](#failure-and-conflict-handling)
- [Remaining gaps](#remaining-gaps)
- [Related designs](#related-designs)

## Purpose and scope

The simulator supports editing each building's dimensions, floors, rooms, doors, lights, sensors and controller connections, with saved design state in PostgreSQL. This is a local-development simulator, not an electrical engineering or code-compliance tool. Instrumentation uses a separate PostgreSQL schema. See the [editor technical guide](../technical/building-editor.md), [simulator guide](../technical/building-control.md) and [instrumentation guide](../technical/building-instrumentation.md).

## Current workflow

The dashboard's **Edit design** action opens the editor directly for an authorized editor or owner. The editor loads a read-only snapshot and does not prompt for MFA or reconcile uncertain saves on entry. Multiple editors may work concurrently. The editor offers an SVG plan, item list and forms, session undo/redo, save, JSON export and exit. Edits remain in browser memory and do not change the running simulation until saved. Floor and item deletion and leaving with changes prompt for confirmation. Protected mutations require verified MFA; when a save is denied for missing proof, the local draft remains and the user explicitly saves again after hosted verification. The UI reports saved and running revisions separately, with activation and cleanup status and retry controls.

The [workspace UX refresh](microsite-spa-spec.md#proposed-workspace-ux-refresh) describes the implemented direct editor action and Save-time MFA flow.

The editor can replace its local design with a one-floor blank building or the original four-floor template after confirmation. The replacement is undoable, but unapplied form values are discarded. New IDs prevent reuse of retired entities; saving replaces previous devices and initiates controller cleanup.

Existing plan items can be dragged in select or move mode. The preview snaps to the grid, Escape cancels, and moving a room translates its fixtures. A completed move is undoable; invalid intermediate positions remain in the editor with validation feedback. Click-to-place and labelled item-list and form alternatives remain available.

Selected rooms can be resized from a bottom-right plan handle. Resizing is grid-snapped, keeps the top-left and existing fixtures fixed, respects building bounds and minimum dimensions, and rejects changes that would leave fixtures outside the room or doors off its boundary. Escape cancels the preview; a completed resize is one undoable edit. Activating the handle by click, tap, Enter or Space focuses the room-width property.

The browser refreshes status every 20 seconds. Unsaved changes and undo/redo history are held only in the open browser session; undo after a save creates unsaved changes. Save compares the observed edit revision. On conflict, editing and saving stop; users can export local edits or explicitly discard them and load the current saved design. An uncertain save must be fenced atomically before loading the saved design; a plain read cannot exclude a late save. Pending save revisions are retained in origin-local storage before dispatch, so reopening on the same origin fences them before loading. See [failure and recovery](../technical/building-editor.md#failure-and-recovery) for storage limitations.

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
    Check("Check editor access") -->|unavailable| View("Show access status; keep viewing")
    Check -->|available| Entry("Open editor")
    Entry --> Load("Load saved design")
    Load -->|load failed| Error("Show error and retry")
    Load -->|loaded| Access("Represent legacy access as editable objects")
    Access --> Edit("Edit in browser memory")
    Edit -->|confirm blank or default| Template("Replace local design with new identities")
    Template --> Edit
    Edit -->|save| Validate("Validate for save")
    Validate -->|invalid| Edit
    Validate -->|valid| Saved("Persist saved design")
    Saved --> Activate("Attempt activation")
    Activate -->|success| Active("Running design and access geometry updated")
    Activate -->|failure| Failed("Saved; activation failed")
    Failed --> Retry("Editor retry or restart")
    Retry --> Activate
    Edit -->|revision conflict| Recovery("Stop writes; export or load saved design")
    Edit -->|exit with unsaved changes| Exit("Confirm discard and leave")
    Active --> Exit
    classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
```

## Building design and validation

The JSON design contains `revision`, `width`, `depth` and `floors`. Each floor has an ID, number, controller ID and X/Z position, rooms, and optional `walkways` and `stairs` arrays. Each room has ID, name, X/Z top-left, width, depth, one sensor, and door and light arrays. Doors have IDs and positions; sensors and lights also carry their controller ID. Walkways and stairs have IDs, X/Z top-left and width/depth; stairs also specify `east` or `west` as the direction of ascent. A stair belongs to its lower floor and connects it to the next numbered floor. Coordinates are absolute metres. Names are display text, not identifiers.

New buildings start with one empty floor and its controller in a 20 × 20 m footprint. The optional default template uses a 10 × 8 m design with four floors, nine rooms, nine sensors and 37 strips. The seed preserves the IDs and English names from `DeviceIds.CreateBuilding()`, including `DeviceIds.Sensor` for each room, and has stable generated door IDs. When the editor starts from the default template, it replaces the template's IDs with new ones to avoid reusing retired identities. Room rectangles, door and fixture positions approximate the original 3D arrangement on the 0.5 m grid. Existing saved and active designs retain their dimensions and coordinates. The editor shows its local design, while the 3D view uses the active design geometry; legacy access is generated relative to its footprint without modifying stored data. New rooms and floors receive new IDs, a sensor or controller respectively, and logical connections can be edited. Room state exposes `sensorId`; legacy state without it uses the original floor/room-derived ID.

For save, server validation requires:

- 1–10 floors, numbered contiguously from 1, and building width/depth each 2–100 m on the 0.5 m grid.
- Non-overlapping rectangular rooms, at least 1 × 1 m, on the grid and within the footprint; room names must not be blank.
- Controllers within the footprint; doors on a room boundary; sensors and lights within or on their room boundary. All positions are on the grid.
- Walkway and stair rectangles have positive dimensions and fit within four metres of the footprint; their coordinates need not be on the grid. Each floor has at most 256 walkways and 32 stairs. Stairs cannot start on the top floor, and ascent direction must be `east` or `west`.
- One sensor per room and every sensor and light connected to that floor's controller. Doors and light lists may be empty.
- Globally unique, nonempty IDs of at most 128 ASCII letters, digits, hyphens or underscores; removed saved IDs cannot be reused or changed to another entity type.

Unsaved in-memory edits may temporarily be invalid. A save request must be structurally well formed, with required arrays, objects and safe unique IDs; references are safe IDs or null, names are at most 256 characters, and payloads are bounded to 100 floors and 10,000 entities. The browser also validates before save; server validation is authoritative and reports paths and messages.

## Persistence and runtime integration

Building Control stores saved and active designs, edit revision, retired IDs and cleanup work in PostgreSQL's `control` schema. Instrumentation stores telemetry in the `telemetry` schema of the same `devices` database. Each application uses its own database role. PostgreSQL 18 or later supplies UUIDv7 primary-key defaults; externally meaningful design, controller and event IDs remain separate. The Compose database volume is shared across the container/release and live-development modes. A fresh schema starts with no buildings; each created building receives an initial design. This environment does not import or migrate prior SQLite files. See the [development environment guide](../technical/development-environment.md) for setup, data retention and recovery notes.

The database stores saved and last active designs, edit revision, retired IDs and cleanup status. Save compares the client's observed edit revision and atomically creates a new design version and advances the saved pointer, then separately attempts activation. Activation retains compatible live state for retained device IDs and drops removed devices; state itself is not restored across process restart. Removed controllers are enqueued for cleanup only as part of successful activation. Older active work is fenced by saved or active revision and retired IDs cannot be reused.

Older designs with absent or null access arrays retain their legacy generated geometry. Opening one in the editor creates editable access objects in the browser; saving persists those objects with stable IDs. Empty arrays explicitly remove that floor's corresponding generated objects. Session undo includes changes to access objects.

On startup the service restores the last active design and retries a different saved revision. If it fails, the restored active design remains running. Activation failure is represented in the current process and recomputed by startup retry, not stored as a separate durable failure record. After a runtime failure, an editor can retry, or restart can retry; no periodic activation retry is implemented.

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
    Editor("Local editor") -->|save with expected revision| API("Simulator editor API")
    API -->|transactional saved design| DB[("PostgreSQL<br/>control schema")]
    API -->|activate saved revision| Runtime("Simulator runtime")
    Runtime -->|commit active and enqueue removals| DB
    Runtime -->|building view and design status| Browser("Simulator browser")
    Runtime -->|controller snapshot| Dashboard("Instrumentation")
    DB -->|restore active; retry saved on startup| Runtime
    DB -->|pending or failed cleanup| Publisher("MQTT publisher")
    Publisher -->|empty retained payload| Broker("MQTT broker")
    Dashboard --> Telemetry[("PostgreSQL<br/>telemetry schema")]
    classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
```

The publisher tries pending and failed cleanup while MQTT is connected, normally every five seconds; a retry request accelerates the next check. Successful broker publication marks the item completed; failures remain durable and retryable. Cleanup completion and failure updates are fenced by active revision. Activation and cleanup are separate from MQTT publication; HTTP mutation responses do not wait for MQTT. This does not constitute end-to-end subscriber confirmation.

Instrumentation discovers building IDs and polls each building's `/api/buildings/{buildingId}/controller-snapshot`, containing the active design revision and controllers. It persists membership, removes absent controllers' current state and observation timestamps, preserves historical events, and tombstones removed IDs to reject late telemetry. Equal revisions must have equal membership; stale revisions and reused tombstones are rejected. APIs and MQTT use only building-scoped paths; no legacy fallback is provided.

### Current control schema

The current control schema is version 3. A fresh schema applies [`001_initial.sql`](../../database/control/001_initial.sql), including `details_revision` and attempt fencing. Versions 1 and 2 are not upgraded. The telemetry schema remains version 1 and fresh-only; see its [initial SQL](../../database/telemetry/001_initial.sql). Runtime Building Control validates version 3 only and does not apply DDL. Runtime roles cannot alter schema objects or version markers. Unsupported, unversioned, missing or incomplete schemas fail without modifying their data.

| Table | Fields and constraints |
| --- | --- |
| `building` | UUIDv7 `id`; name; paired nullable WGS84 latitude/longitude; optional creator ID; saved/active design pointers; edit revision; unique runtime lease key; creation and update timestamps. |
| `building_design` | UUIDv7 `id`; `building_id`; JSONB `design`; revision unique within the building; timestamps. |
| `building_member` | UUIDv7 `id`; building and user-account IDs unique together; viewer, operator, editor or owner role; timestamps. |
| `building_invitation_attempt` | UUIDv7 `id`; unique attempt UUID, building, actor and terminal status; timestamps. Permanent tombstones fence delayed owner invitation requests. |
| `retired_design_entity_id` | UUIDv7 `id`; `building_id`; `external_id` unique within a building; entity type; retirement and row timestamps. |
| `controller_mqtt_retained_cleanup` | UUIDv7 `id`; `building_id`; `controller_id` unique within a building; active design revision and status; timestamps. This queue handles active-design controller removals. |
| `audit_event` | Append-only successful mutation and editor actions with actor, action, target, outcome and correlation metadata; bounded 90-day retention. |
| `schema_version` | Durable version `3`, singleton key, application time and timestamps. |

Both design pointers must reference rows owned by the same building, even when they point to the same design. The store treats saved design content and revision as immutable: saving creates a new version row and moves the saved pointer; successful activation moves the active pointer separately. Tables automatically update `updated_at`; `applied_at` remains the schema application time. Audit writes are append/read only to the runtime role; the bounded `SECURITY DEFINER` retention function removes at most 1,000 events older than 90 days per invocation. The retention worker processes up to 10 batches per run by default and retries after 60 seconds when backlog remains or a batch fails.

Simulator mutation events pass through a bounded in-memory queue. Queue overflow, exhausted write retries and events remaining at shutdown are counted and exposed as `auditEventsDropped` on authenticated Building Control `/api/buildings/{buildingId}/status`, alongside queue capacity. The API does not expose audit-event reads.

## Access and API

The Building Control API requires a validated JWT for every route except `/health/live`. User routes require building membership: viewer for reads, operator for simulator mutations, and editor for editor routes. The two editor GET routes require the editor role but not MFA; editor POST mutations additionally require verified access-token MFA (`amr=mfa` or the authenticated-MFA claim). Instrumentation's machine-only discovery and snapshot routes require `simulator:read`. The gateway forwards a signed-in user's access token after stripping client-supplied authorization and forwarding headers. Localhost access and the internal NGINX-to-gateway ingress credential do not bypass API authorization. See the [accounts and sign-in specification](accounts-and-sign-in-spec.md#api-authorization) and [development environment guide](../technical/development-environment.md#local-access-and-limitations).

The browser periodically reads `GET /api/buildings/{buildingId}/capabilities`, which returns non-cached `mutationsAllowed`, role-only `editorAllowed`, `editorMfaRequired` and MFA-gated `ownerAllowed` flags for the current request. Role-authorized users can open the editor and work on a local draft without MFA; the API still enforces verified proof for each protected mutation.

The API uses camelCase JSON and exposes:

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/buildings/{buildingId}/building-editor` | Saved `design`, `activeDesign`, `editRevision`, `activationStatus`, cleanup |
| `GET` | `/api/buildings/{buildingId}/building-editor/default-design` | Original seed design used by the editor's default template |
| `POST` | `/api/buildings/{buildingId}/building-editor/save` | Save `{ "expectedRevision": n, "design": {...} }`, then attempt activation |
| `POST` | `/api/buildings/{buildingId}/building-editor/reconcile` | Fence an uncertain save's `{ "expectedRevision": n }` and return current state |
| `POST` | `/api/buildings/{buildingId}/building-editor/retry` | Retry activation |
| `POST` | `/api/buildings/{buildingId}/building-editor/retry-cleanup` | Request cleanup retry; returns `202` |

The two `GET` endpoints return data without reconciling pending saves. Use the returned `editRevision` as `expectedRevision` for save. Invalid input returns `400` with validation errors; a stale revision returns `409`; disallowed editor requests return `403`. All editor POST mutations, including reconciliation, require verified MFA. Reconciliation locks the save's building row and advances the edit revision only if it still equals the uncertain save's revision; otherwise it returns the newer state. It does not activate or alter a design, and the next design revision can have a gap. Save success does not imply activation success: inspect `activationStatus`, `design.revision`, `activeDesign.revision` and cleanup entries. `GET /api/buildings/{buildingId}/building-view` returns the selected building's active design and current controllers together.

The read-only `GET /api/buildings/{buildingId}/building-design-status` is not editor-restricted. It returns `savedRevision`, `runningRevision`, `activationStatus`, `pendingCleanup`, `failedCleanup`, and `completedCleanup`. The simulator header polls it every five seconds after a response and displays an unavailable state on failure. A changed running revision refreshes the building view and controls; if that fails, the header reports the error and retries on a later poll.

## Failure and conflict handling

- Loading errors are shown with retry. Invalid saves preserve the prior saved design and local edits.
- Concurrent editors can open independently; stale saves return a conflict rather than overwriting newer designs.
- A persistence failure leaves local edits in memory; closing or reloading the browser loses unsaved edits.
- A saved revision can remain pending or failed while the previous active design runs. Cleanup remains pending or failed until a successful broker publish; retry and status are separate from activation.
- PostgreSQL connection or schema failures prevent normal store initialization; the application does not fall back to SQLite or an empty design. Backups are not automatic; follow the [database recovery notes](../technical/development-environment.md#backup-and-restore).

## Remaining gaps

- Access objects and room geometry are illustrative and do not guarantee a connected or accessible route from each interior door. The seed approximates the baseline room geometry.
- The APIs enforce JWT authentication and permissions, but production hosting, secret management, operations and deployment are not implemented. Development credentials are not production secret storage.
- Automatic backups and a periodic activation retry are not implemented.
- The PostgreSQL owner lease is fail-stop protection for a single Building Control process; it is not distributed fencing or high availability.
- Cleanup indicates broker publication, not acknowledgement by every subscriber. A [broker-backed test](../technical/building-control.md#running-and-testing) covers ingestion, direct snapshot reconciliation and retained-message cleanup; it does not cover HTTP polling, disconnects or process restarts. Accessibility and desktop/mobile verification remain broader than this test.
- Legacy UX and design documents remain design references and may describe proposed behavior beyond the current implementation.

## Related designs

- [Editor UX](../ux/building-control/editor/ux.md)
- [Editor UI](../ux/building-control/editor/ui.md)
- [Shared design language](../ux/design-language.md)
- [Building Control design](../ux/building-control/main/design-language.md)
- [Original project plan](plan.md)

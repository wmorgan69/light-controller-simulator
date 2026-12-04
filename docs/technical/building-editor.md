# Building editor

## Table of contents

- [Purpose](#purpose)
- [Running locally](#running-locally)
- [Editing and saving](#editing-and-saving)
- [Design and validation](#design-and-validation)
- [API and concurrency](#api-and-concurrency)
- [Persistence and activation](#persistence-and-activation)
- [Failure and recovery](#failure-and-recovery)
- [Implementation and tests](#implementation-and-tests)

## Purpose

The building editor is part of the [Building Control](building-control.md). It edits a building's dimensions, floors, rooms, doors, sensors, light strips, controllers, walkways, stairs and logical connections. The plan and wiring are illustrative, not an electrical or compliance design.

The [editor specification](../plans/building-editor-spec.md) describes the design contract, validation rules, state flow and remaining gaps. The [editor UX guide](../ux/building-control/editor/ux.md) describes the interface.

## Running locally

From the repository root in PowerShell:

```powershell
Remove-Item Env:\ConnectionStrings__ControlInitialization -ErrorAction SilentlyContinue
$env:ASPNETCORE_ENVIRONMENT = 'Development'
dotnet run --no-launch-profile --project src\building-control\api\Devices.BuildingControl.Web.csproj --urls http://localhost:5146
```

The API runtime requires the `ConnectionStrings:Control` PostgreSQL connection and valid `Security:Authority` and `Security:Audience` settings; it starts the API only and does not serve the editor UI. The control schema must be at version 3 before the API starts; runtime startup validates version 3 and does not apply schema changes. In Compose, a one-shot initializer handles fresh schemas. For direct-host use, provision the schema and run the initializer with the separate `control_migrator` connection before starting the API. For a fresh schema, the initializer applies [`001_initial.sql`](../../database/control/001_initial.sql). Older databases are not upgraded; see the [development guide](development-environment.md#postgresql-and-fresh-data). Run the initializer in a dedicated PowerShell process; remove the initialization connection from the environment before starting the API, which receives only the runtime `control_app` connection:

```powershell
try {
    $env:ConnectionStrings__ControlInitialization = 'Host=localhost;Database=devices;Username=control_migrator;Password=<development-secret>'
    dotnet run --no-launch-profile --project src\building-control\api\Devices.BuildingControl.Web.csproj -- --initialize-control
    if ($LASTEXITCODE -ne 0) { throw "Control schema initialization failed with exit code $LASTEXITCODE." }
}
finally {
    Remove-Item Env:\ConnectionStrings__ControlInitialization -ErrorAction SilentlyContinue
}
```

The API process receives only the runtime `control_app` connection and validates schema version 3 read-only at startup. The initializer creates a fresh version-3 schema; it does not migrate or reset data. Unsupported, older, missing, unversioned or partial schemas fail closed without modifying existing data. Editor reads require building membership with at least the editor role; editor mutations additionally require verified access-token MFA: `amr=mfa` or exactly one `https://devices.example/mfa_authenticated` claim equal to `true`. The legacy `mfa_required` marker alone is insufficient. To use the editor UI, open `http://localhost:5080/building-control/` through the Compose gateway and sign in with an authorized account. The browser sends editor requests through the gateway at `/api/building-control/*`; the gateway removes client-supplied authorization and forwarding headers and attaches the session's access token. See the [development environment guide](development-environment.md#local-access-and-limitations), the [SPA shell guide](spa-shell.md) for how the UI is mounted, and the [accounts and gateway guide](accounts-and-gateway.md) for session and MFA details.

The browser checks the selected building's `/api/building-control/buildings/{buildingId}/capabilities`; `editorAllowed` represents the editor role and does not depend on MFA. The direct **Edit design** action opens the editor immediately for an authorized editor or owner. A dashboard deep link loads the same editor directly; there is no intermediate confirmation and opening the editor does not reconcile an uncertain save. The `GET /building-editor` snapshot is read-only. Save, activation retry, cleanup retry and uncertain-save reconciliation remain server-protected mutations. In Compose, NGINX adds `Content-Security-Policy: frame-ancestors 'none'` and `X-Frame-Options: DENY` to both websites; these headers prevent framing but do not replace authentication. Do not expose the gateway through a non-loopback listener or another proxy.

## Editing and saving

Opening the editor loads the saved design. Multiple editors may work concurrently. Applied design changes exist only in the open browser session until saved. Undo/redo history and unapplied form values are session-only and are not saved with the design. **Exit editor** confirms before discarding unsaved changes; closing or reloading also loses session-only state. JSON export can preserve local work, including a marked recovery export when pending form values cannot form a valid design.

Dashboard editor links include `returnTo=dashboard`. A confirmed exit replaces the editor route with the dashboard and preserves `buildingId`; direct editor URLs without that marker retain the Building Control exit destination. No arbitrary return URL is accepted.

New rooms place their sensor at the room centre, snapped to the 0.5 m device grid. In select or move mode, a selected room has a bottom-right resize handle with a grid-snapped preview, Escape cancellation and one undoable edit on drop. The top-left and existing fixtures stay fixed; dimensions are clamped to at least 1 m and the building bounds. As with the properties form, a resize that would leave fixtures outside the room or doors off its boundary is rejected. Clicking, tapping, or pressing Enter or Space on the handle focuses the room-width property. The plan uses labelled group semantics to expose that button. Choose **Select**, then **Clear selection** to remove the handle and select overlapping items on the plan, with confirmation before discarding unapplied properties.

**Start blank** replaces the editor design with one empty floor in a 20 × 20 m building. **Start with default building** uses the four-floor layout in a 10 × 8 m footprint. Both ask for confirmation, discard unapplied form values, and can be undone before or after saving. They do not affect the saved or running design until **Save and activate**. The replacement uses new identities, so saving it replaces the previous devices and schedules removed controllers for cleanup.

The plan's icon toolbar selects select, move, room, door, light, walkway and stairs tools. Tooltips identify the icons, and the active tool is shown in text. In select or move mode, drag an existing item to move it. The preview snaps to the 0.5 m grid; moving a room also translates its fixtures. Escape cancels the preview, and a completed move is one undoable edit. Pending form values require confirmation before they are replaced. An invalid drop remains in the session with a validation message and must be corrected before saving. Creation and move tools also support click-to-place; the item list and labelled forms remain available for selection and precise positioning without dragging. The item list offers buttons to add a walkway or stairs at the origin, then edit their properties. Stairs begin on the selected lower floor and connect to the next numbered floor; the upper floor shows the incoming stairs and links back to their properties. A walkway or stairs can be resized, moved, or deleted with confirmation and undo. Removing upper floors also removes stairs that would no longer connect to a floor. Each room requires a sensor and each floor requires a controller. Logical plan connections use right-angle routes and are not physical cable routes.

Doors appear as wall-aligned rectangles and controllers as boxes on the plan. Zoom and pan controls provide a closer view; **Fit all** restores the full plan and its exterior margin. Room labels are clipped to their boundaries, with full names available in **Items and connections** and the selection label. To delete an item, select it on the plan or in **Items and connections**, then choose **Delete selected item** above the plan and confirm. Controllers and sensors cannot be deleted independently.

**Save and activate** validates and persists the design, then attempts activation. The editor shows a brief status and highlights pending or failed controller cleanup; expandable details show saved and running revisions, activation status and cleanup counts. A successful save does not guarantee activation: if activation fails, the previous design remains running and the saved design can be retried. Undo after saving creates new unsaved changes.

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
    Access("Check editor access") -->|allowed| Load("Load saved design")
    Access -->|unavailable| View("Show access status; viewing remains available")
    Load -->|failure| LoadError("Show error; retry or return")
    LoadError -->|retry| Load
    Load -->|loaded| Edit("Edit in browser memory")
    Edit -->|save| Validate("Validate local design")
    Validate -->|invalid| Edit
    Validate -->|valid| Save("Save with expected revision")
    Save -->|MFA required| Verify("Verify in hosted flow")
    Verify -->|completed: retain draft| Edit
    Save -->|conflict or outcome unknown| Recovery("Export local edits if needed")
    Recovery -->|unknown: confirm discard| Fence("Fence the attempted revision")
    Fence -->|failure: retain draft| Recovery
    Fence -->|success| Reload
    Recovery -->|known conflict: confirm discard| Reload("Discard edits and load saved design")
    Reload --> Edit
    Save -->|saved| Activate("Attempt activation")
    Activate -->|success| Active("Running design updated")
    Activate -->|failure| Failed("Previous design remains running")
    Failed -->|retry or restart| Activate
    classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
```

## Design and validation

Design JSON contains `revision`, `width`, `depth` and `floors`. A floor contains its stable ID, number, controller ID and position, rooms, and optional walkway and stair arrays. Each room contains its stable ID, name, geometry, one sensor, doors and light strips; sensors and lights reference a controller. Each walkway and stair has an ID and rectangle in metres; each stair has an ascent direction. Stairs connect adjacent floors. Legacy null or absent arrays are represented as editable objects when opened and are persisted on save; empty arrays mean no corresponding objects. Existing saved and active designs retain their dimensions and coordinates. The 3D view uses the active design geometry at every revision and generates missing legacy access in memory; no stored design is rewritten merely by viewing it.

For save, the server requires 1–10 consecutively numbered floors, dimensions from 2–100 metres on a 0.5-metre grid, and non-overlapping rooms within the building footprint. Doors must lie on room boundaries; sensors and lights must lie within or on their rooms and connect to their floor's controller. IDs must be unique, safe and stable; retired IDs cannot be reused. Server validation is authoritative and returns field-path errors. See the [complete validation rules](../plans/building-editor-spec.md#building-design-and-validation).

## API and concurrency

The simulator exposes these editor endpoints using camelCase JSON:

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/buildings/{buildingId}/building-editor` | Read saved and active designs, edit revision, activation and cleanup status |
| `GET` | `/api/buildings/{buildingId}/building-editor/default-design` | Read the original four-floor template without changing saved or running state |
| `POST` | `/api/buildings/{buildingId}/building-editor/save` | Save `{ "expectedRevision": n, "design": {...} }` and attempt activation |
| `POST` | `/api/buildings/{buildingId}/building-editor/reconcile` | Fence `{ "expectedRevision": n }` for an uncertain save and return current editor state |
| `POST` | `/api/buildings/{buildingId}/building-editor/retry` | Retry activation |
| `POST` | `/api/buildings/{buildingId}/building-editor/retry-cleanup` | Request asynchronous controller cleanup retry |

Use the returned `editRevision` as the next save's `expectedRevision`. A stale revision returns `409`, invalid designs return `400`, and disallowed editor requests return `403`. On conflict, the browser keeps local changes for export and requires explicit recovery before saving.

For an unknown save outcome, send the save's original `expectedRevision` to `reconcile`, not a plain GET. The transaction locks the same building row as save. If save wins, reconciliation returns its resulting state; if reconciliation wins, it advances `editRevision` without changing the saved or active design, so the old save cannot commit. If the revision has already advanced, reconciliation is idempotent and returns current state; a future or nonpositive revision returns `409`. A failed or interrupted reconciliation is not proof of an outcome and must be retried. Reconciliation records an audit event in the same transaction. An edit revision can exceed the saved design revision and subsequent design revisions can have gaps.

The two `GET` editor endpoints require editor or owner membership but do not require MFA; the editor snapshot is read-only and does not reconcile pending saves. All `POST` editor endpoints require editor or owner membership plus verified access-token MFA. Design status and building-view reads require viewer membership. Every route is scoped to the UUID `buildingId`; an unknown building or missing membership returns `404`. These are API-local paths; browser calls use the `/api/building-control/` gateway prefix. The [HTTP examples](../../src/building-control/api/Editor/BuildingEditor.http) include building selection, save, reconciliation and retry requests. **The save example replaces the selected building's design**; use an isolated database and an authorized token.

## Persistence and activation

`BuildingDesignStore.cs` persists saved and active designs, edit revision, retired IDs and cleanup work in PostgreSQL's `control` schema. The application connects to the shared `devices` database as `control_app`; Instrumentation uses the separate `telemetry` schema and `telemetry_app`. PostgreSQL 18 or later supplies UUIDv7 primary-key defaults. Stable editor entity and controller IDs remain separate from database keys.

The current control schema is version 3. A fresh schema applies [`001_initial.sql`](../../database/control/001_initial.sql), including `details_revision` and attempt fencing. Older schemas are not upgraded. The current telemetry schema remains version 1 and fresh-only. Separate control and telemetry initialization roles own their schemas; runtime application roles cannot alter schemas or update version markers. Runtime Building Control validates version 3 only. Unsupported older or unversioned schemas fail without modifying their data. Existing SQLite databases are neither imported nor deleted; this PostgreSQL-only setup does not migrate from SQLite. See the [telemetry schema](../../database/telemetry/erd.mmd), [persistence guide](building-control.md#persistence-and-backup), and the [development environment guide](development-environment.md#postgresql-and-fresh-data).

The [current control schema](../plans/building-editor-spec.md#current-control-schema) uses immutable design version rows and same-building saved and active pointers, and includes append-only audit events with bounded 90-day retention. Building Control runs a separate editor/runtime per building up to the configured `BuildingControl:MaxBuildings` (default 10); see its [ERD](../../database/control/erd.mmd). Incompatible schemas are rejected without changing their data.

Save and activation are separate. Activation preserves compatible live state for retained device IDs and queues removed-controller MQTT cleanup only after activation succeeds. On startup, the last active design is restored and a different saved revision is retried. Cleanup is durable and asynchronous; its status represents broker publication, not acknowledgement by every subscriber. See the [runtime and persistence flow](../plans/building-editor-spec.md#persistence-and-runtime-integration).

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
    Editor("Browser editor") -->|save| API("Building Control editor API")
    API -->|store saved design| DB("PostgreSQL control schema")
    API -->|attempt activation| Connector("Simulated device connector")
    DB -->|startup: read designs| Restore("Connector restores active design")
    Restore --> Compare("Compare saved and active revisions")
    Compare -->|different: retry saved| Connector
    Compare -->|same| Ready("Continue with active design")
    Connector -->|saved design activation callback| Commit("Editor service commits active design")
    Commit -->|success: enqueue removed controllers| DB
    Connector -->|saved activation fails| Previous("Previous design remains running")
    Connector -->|current controller state| Snapshot("Building Control snapshot API")
    Snapshot -->|HTTP polling| Instrumentation("Lighting Instrumentation")
    DB -->|pending or failed cleanup| Publisher("MQTT publisher")
    Publisher -->|clear retained controller state| Broker("MQTT broker")
    Broker -->|optional telemetry| Instrumentation
    classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
```

## Failure and recovery

- **Save fails:** local edits remain in the open browser. Correct validation errors; export before leaving if needed. If the outcome is uncertain, editing and saving stop until the user explicitly reconciles and discards local changes; export first if needed. Failure to reconcile retains the draft and uncertain state.
- **Exit or reload with an outstanding save:** before sending a save, the browser records its expected revision in a per-building origin-local registry. A Web Lock serializes registry changes, save dispatch and recovery across same-origin tabs; Web Locks, secure-context cryptography and persistent local storage are required. The registry key hashes the building ID; it contains random marker IDs and revisions, not drafts. Hashes are deterministic, not confidentiality or account isolation: later users or scripts sharing the origin can inspect the registry and test known building IDs. Opening a snapshot does not fence an outstanding save; the editor reports an uncertain conflict and blocks further edits until the user explicitly confirms recovery to load the current saved design. Do not clear storage before recovery; clearing browser data or switching origins/devices removes this safeguard.
- **First open after the registry upgrade:** the editor adopts legacy per-marker records and reads the saved design without fencing. If a pending marker is found, the editor blocks edits until the user explicitly recovers and fences the revision. Close or reload older tabs before using the upgraded editor: older code does not participate in the cross-tab lock. Old raw-ID markers for other buildings remain until their building is opened and recovered; markers missed by best-effort cleanup can remain longer. Concurrent editors can encounter a revision conflict if explicit recovery fences an outstanding save.
- **Revision conflict:** editing stops. Export local work, or explicitly discard it and load the current saved design.
- **Activation pending or failed:** the saved design may differ from the running design. Retry activation or restart the simulator to retry.
- **Cleanup pending or failed:** the publisher retries while MQTT is connected. The editor also offers a retry action.
- **Access unavailable:** a viewer may use the live simulator, but cannot open the editor. Editors and owners can inspect and change a local draft without an MFA prompt. A protected mutation denied for missing MFA offers hosted verification, retains the draft and requires the user to explicitly retry; verification never replays a mutation.

## Implementation and tests

The editor interface is the React component [BuildingEditor.tsx](../../src/building-control/ui/frontend/editor/BuildingEditor.tsx), with editor-specific types in [BuildingEditor.types.ts](../../src/building-control/ui/frontend/editor/BuildingEditor.types.ts). Its TypeScript helpers [building-editor.ts](../../src/building-control/ui/frontend/editor/building-editor.ts) and [building-editor-state.ts](../../src/building-control/ui/frontend/editor/building-editor-state.ts) handle validation and session state. The server uses [BuildingEditorService.cs](../../src/building-control/api/Editor/BuildingEditorService.cs), [BuildingDesignStore.cs](../../src/building-control/api/Building/BuildingDesignStore.cs), and [BuildingDesign.cs](../../src/shared/Devices.Contracts/BuildingDesign.cs); `Devices.Security` enforces JWT permissions.

From the repository root:

```powershell
dotnet test tests\building-control\api\Devices.Simulator.Tests\Devices.Simulator.Tests.csproj --filter "FullyQualifiedName~BuildingDesignTests|FullyQualifiedName~BuildingEditorServiceTests|FullyQualifiedName~BuildingEditorApiTests|FullyQualifiedName~SimulatorCapabilitiesTests|FullyQualifiedName~ControlAudit"
node --import tsx --test tests\building-control\ui\building-editor.test.ts tests\building-control\ui\building-editor-ui.test.ts tests\building-control\ui\localization-en.test.ts
npm run test:components
```

These focused tests supplement the solution build and test commands in the [simulator guide](building-control.md#running-and-testing).

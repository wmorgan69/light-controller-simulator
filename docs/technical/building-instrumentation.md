# Building Instrumentation

The current Lighting Instrumentation application monitors lighting; other building systems are not yet supported.

## Table of contents

- [Purpose](#purpose)
- [Design](#design)
- [Telemetry architecture](#telemetry-architecture)
- [Dashboard information hierarchy](#dashboard-information-hierarchy)
- [State and offline semantics](#state-and-offline-semantics)
- [MQTT and HTTP inputs](#mqtt-and-http-inputs)
- [Persistence](#persistence)
- [API](#api)
- [Source tree](#source-tree)
- [Configuration](#configuration)
- [Running and testing](#running-and-testing)

## Purpose

The instrumentation application presents the latest building state and recent device events. It is a telemetry consumer: it should not depend on in-process simulator internals.

## Design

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
  Poller("HTTP snapshot poller<br/>M2M simulator:read JWT") -->|Plain HTTP bearer · development network only| Simulator("Building Control API")
  Simulator -->|Controller snapshot| Store("Telemetry store")
  Simulator -->|state changes and heartbeats| Broker
  Broker("MQTT broker") -->|authenticated telemetry| Store
  Poller -->|poll outcomes and response durations| Traffic("Bounded in-memory traffic observations")
  Broker -->|valid telemetry messages| Traffic
  Traffic --> Monitor("Traffic monitor")
  Store -->|latest controller state| Summary("Dashboard summaries")
  Store -->|latest controller state| Floors("Floor cards")
  Store -->|device events| Events("Recent events")
  Store --> Database[("PostgreSQL<br/>devices · telemetry schema")]
  classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
```

The UI prioritizes building-wide health and lighting activity, then floor details, then recent events.

The dashboard is a React application written in strict TypeScript and uses Material UI for its theme and card components. The shell loads `/instrumentation/dist/microsite.js`; `microsite.tsx` mounts `Dashboard.tsx` inside the shared building-selection boundary and uses `/api/instrumentation` for browser API calls. `main.tsx` and `wwwroot/index.html` remain the standalone page entry points. `telemetry.ts` owns browser polling and summary calculations, with API types in `types.ts`. The Vite bundle includes the dashboard styles in `frontend/styles.css` and `frontend/base.css`. The shell serves the microsite separately from the API process. The [SPA shell guide](spa-shell.md) describes this integration. See the [frontend build and test commands](../README.md#frontend-build-and-tests); Docker builds the sites before publishing the APIs and gateway.

Build the React bundle rather than loading TypeScript source files directly.

## Telemetry architecture

![Telemetry architecture: MQTT broker messages and the HTTP poller feed the telemetry store. The dashboard requests telemetry and events from the store.](../assets/diagrams/lighting-instrumentation-telemetry.svg)

The service runs an HTTP poller alongside the MQTT subscriber; both can contribute telemetry. The poller obtains an Auth0 client-credentials token with only `simulator:read`, caches it until 60 seconds before expiry, and sends it as a bearer token to ID-only building discovery and each scoped snapshot endpoint. It periodically rediscovers buildings, then keeps one telemetry store per discovered building; `Telemetry:MaxBuildings` bounds these stores and defaults to 10. Concurrent token refreshes are serialized. Failed token acquisition clears the cache and marks HTTP polling unavailable; the service never makes an unauthenticated fallback request. The dashboard reports both inputs when available, or HTTP fallback when MQTT is disconnected. It also shows HTTP polling availability, per-building snapshot freshness, and the configured simulator HTTP origin supplied by `/api/buildings/{buildingId}/status`, without credentials, path, query, or fragment. A missing or null origin is shown as not reported; an API failure makes the source and polling state unavailable. The dashboard remains usable without a broker. If neither input is available, it reports **Live telemetry unavailable** and labels cached values and controller statuses as **last observed**, not current.

In the current Compose development stack, the poller uses `http://simulator-api:8080` over the private Docker network. HTTP does not encrypt the bearer token or API traffic; this is a development-network assumption, not secure production transport. Keep the network private. A production deployment must protect this internal hop with HTTPS/TLS; use mTLS where service identity and network-level authentication are required.

The browser refreshes `/api/buildings/{buildingId}/telemetry`, `/events`, and `/status` together every second without overlapping batches. Each batch has a five-second deadline covering fetch and JSON response reads. A failure or timeout clears the live dashboard values, shows API-unavailable messages, and retries automatically. The per-building `/status` response includes `buildingSnapshotAvailable`, indicating whether a successful snapshot was received within the configured stale threshold; this distinguishes an empty current snapshot from an empty store whose first snapshot has not arrived. Timeout, completion, and unmount abort the batch and clear its deadline timer; unmount also cancels polling. Late results from expired requests cannot replace a recovered snapshot. The shell's selected `buildingId` is required; the site does not silently choose another building when it is missing or invalid.

The traffic monitor independently refreshes `/api/buildings/{buildingId}/traffic` about once per second, with a five-second deadline and no overlapping requests. It displays the available observations from the last 60 seconds relative to the server's snapshot time. The response-time chart plots the measured duration of each building-level HTTP snapshot request; one request returns the whole building snapshot, so the data does not represent per-controller latency. The median uses available response-time samples only. A request that fails before receiving an HTTP response has no duration sample. Poll reliability is the successful outcome count divided by successful plus failed poll outcomes; other outcomes are excluded. Incomplete history is labelled, and a rate with no completed outcomes is unavailable rather than zero.

The rhythm map shows each observed HTTP poll as a dot in one building-level lane and separates MQTT heartbeat events from other controller messages in labelled paired lanes. It does not duplicate building-level polls per controller or fill empty time with invented dots. A circular reliability chart summarizes the observed success rate and counts. The 60 seconds is the history window, not the polling interval. Detailed chart explanations are available through a disclosure. A blank second does not imply a failed poll. Controller status comes from the independently refreshed dashboard snapshot, not from traffic; the view labels unavailable or last-observed status, and guide lines do not indicate continuous activity. Unmatched or potentially truncated controller IDs are shown without attributing them to a known controller. Elapsed-time labels and a legend identify traffic, faults and incomplete history. Expandable tables provide controller counts, individual MQTT and fault observations, one-second HTTP outcomes, response-time samples and five-second interval counts. Shaded intervals indicate incomplete traffic history rather than zero; fault history is independent. Reduced-motion preferences disable scrolling transitions. Filters select all observations, MQTT, HTTP, or errors. Pause freezes traffic, fault history and controller-status views and stops traffic requests until resumed; the rest of the dashboard continues. A failed request makes traffic observations unavailable and retries, without clearing the main dashboard; main-dashboard errors do not stop the traffic view. Transport indicators describe the service's MQTT connection and HTTP polling status, not individual device pings.

Failure icons mark distinct device faults first seen in the dashboard's available event history, deduplicated by controller and fault ID; HTTP poll failures remain separate. Light-bulb icons mark observed changes from vacant to occupied by comparing consecutive available snapshots for each room. A room first observed occupied has no known prior state and is not marked; incomplete history can also hide transitions. Conflicting snapshots at the same timestamp and revision leave that room's state unknown. Potentially truncated controller IDs are excluded from this comparison. Nearby observations of the same kind are grouped into one icon at the earliest time; its label lists each observation, and expandable tables retain the individual faults and occupied changes. The interval table and text summary include fault counts separately from HTTP poll errors. The monitor displays when event history was requested using the browser's clock and warns that this independently refreshed history may lag the traffic snapshot. Event history contains at most 500 entries, so a fault observation may represent a pre-existing fault if older events have been evicted; a marker is not a guaranteed fault onset and does not indicate clearance. The active-fault summary remains the source for current fault counts. If the event snapshot is unavailable, the monitor labels fault and presence history unavailable rather than showing zero; pausing freezes the displayed event history and its request time as well.

The instrumentation process keeps at most 500 observations per discovered building in memory: MQTT telemetry messages with valid topics and identities, and completed building snapshot polls, including unchanged snapshots and failed polls. HTTP observations add nullable `responseTimeMs`, measured from `HttpClient.SendAsync` until the complete response body is received; authentication-token acquisition and local JSON parsing are excluded. When no HTTP response is received, the failed poll has no duration. MQTT observations have no response time. A recorded MQTT message may still be rejected by the state store, for example if its controller was retired. Older records can be evicted before 60 seconds during high traffic, and all are lost when instrumentation restarts. Data contains timestamps, source, controller ID when applicable, a generic activity, result and optional HTTP response duration, not payloads, credentials, packet contents, or error details. Controller IDs exceeding 256 UTF-16 code units are shortened with an ellipsis in this view. This is application-level telemetry, not a packet capture or a complete network traffic log.

```mermaid
---
config:
  theme: base
  themeVariables:
    edgeLabelBackground: '#1E293B'
    lineColor: '#60A5FA'
    textColor: '#F8FAFC'
---
flowchart LR
    poll("Non-overlapping browser poll") --> result{"Valid within 5 seconds?"}
    result -->|Yes| transport{"Live input available?"}
    transport -->|Yes| live("Current dashboard")
    transport -->|No| cached("Last observed dashboard")
    result -->|No| unavailable("Abort batch; unavailable; retry")
    classDef panel fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
    class poll,result,transport,live,cached,unavailable panel;
    linkStyle default stroke:#60A5FA,color:#F8FAFC
```

## Dashboard information hierarchy

1. Connection/transport status
2. Controllers online
3. Active faults
4. Lights on
5. Occupied rooms
6. Building-scoped traffic monitor, transport availability and observation history
7. Aggregate on/off/fault fixture activity
8. Floor and room details
9. Recent events

Status is conveyed with text and color. The dashboard does not infer unsupported energy, cost, or historical utilization metrics.

Room names and fixture markers wrap when a controller card is too narrow to show them side by side.

Controller cards use the floor as their heading and show the complete controller ID as wrapping secondary detail. Recent events initially show up to 12 items, with a displayed count of shown and available events. When more are in the current snapshot, a button reveals or collapses the remaining available events; it does not fetch older history. The count describes only the snapshot, not all persisted events.

Room fixture summaries expose faulted fixture counts in visible text and accessible names, and list the faulted strip IDs from telemetry. These do not depend on controller fault records or pointer-only marker titles. Lighting legend labels use `1rem` text with `#536176` on white. The page has no fixed minimum width, so a vertical scrollbar at a 320px viewport does not force page-level horizontal scrolling.

Browser users sign in through the gateway; the shell provides account navigation and sign-out, and the shared building-site header shows the selected building and links to Building Control. The gateway forwards a server-held access token; the Instrumentation API independently requires membership in the selected building. The account boundary distinguishes loading, signed-out, forbidden, error and ready states. In Compose, NGINX binds to host loopback; its private ingress credential does not replace user authentication. The base Compose stack does not publish PostgreSQL or MQTT ports; the optional `compose.override.yaml` publishes PostgreSQL only on `127.0.0.1:5432`. Development credentials are not production secret storage. See the [accounts and gateway guide](accounts-and-gateway.md) and [development environment guide](development-environment.md#local-access-and-limitations).

Browser interface text is in [localization.en.ts](../../src/instrumentation/ui/frontend/localization.en.ts); shared account text is in the [shared resource](../../src/shared/frontend/localization.en.ts). Static markup retains matching English fallback text and labels; update both when changing them. Only English is provided; there is no language selector or automatic culture negotiation. Room names arrive in telemetry from the simulator.

The **Active faults** summary counts active device faults, including sensor faults. The **Lighting activity** legend's **Faulted** count includes only faulted light fixtures. Therefore, a sensor fault can produce 1 active fault while the fixture legend reports 0 faulted lights.

## State and offline semantics

![State transitions: an observed controller is healthy with no faults, faulted with an active fault, or offline after the stale observation timeout. New telemetry returns an offline controller to observed.](../assets/diagrams/lighting-instrumentation-state.svg)

- A controller is online only when its status is `Healthy` or `Faulted`; unknown statuses do not count as online.
- `Faulted` controllers remain online.
- Fixtures count as on only if `IsOn` is true and `IsFaulted` is false.
- Faulted fixtures are shown separately from off fixtures.
- `Telemetry:StaleAfterSeconds` controls when an unobserved controller becomes offline.
- Older revisioned MQTT telemetry does not replace a newer controller state. Changed HTTP states retain the existing fallback behavior and can replace a state with a higher controller revision, for example after a simulator restart.

## MQTT and HTTP inputs

The subscriber listens only to the scoped telemetry topic shape:

```text
buildings/+/controllers/+/telemetry
```

The subscriber uses TLS with a configured CA and verifies the broker hostname. TLS failures appear in MQTT transport status; authenticated HTTP polling remains active.

When connected, Building Control publishes a non-retained heartbeat for each simulated controller approximately every 10 seconds on its telemetry topic. An accepted current heartbeat refreshes controller observation freshness without adding a persistent device event. Instrumentation rejects retained, stale, excessively future-dated, replayed, unmatched or explicitly offline heartbeats; publisher and subscriber clocks must therefore be synchronized. These checks are not cryptographic replay protection and still depend on trusted MQTT publishers. A heartbeat demonstrates simulator publication, not connectivity to an individual physical controller. State changes continue to be published independently, and HTTP snapshots remain available as a fallback.

For each MQTT message, the topic must have exactly the form `buildings/{buildingId}/controllers/{controllerId}/telemetry`; its building must be a UUID for a discovered building, and its nonempty controller ID must match both the telemetry `ControllerId` and `State.Id`. Malformed topics, unknown buildings, invalid IDs, mismatches, malformed JSON, and structurally invalid controller, room, light-strip, or fault data are rejected. Fault scope and target semantics are not validated. Validation does not authenticate publishers or limit message and collection sizes; broker access controls and packet limits are still required. Persisted event history has no automatic size limit or retention policy, so monitor storage and restrict who can publish.

On discovery, and periodically thereafter even while MQTT is connected, the HTTP poller first requests the machine-only discovery endpoint. In the Compose stack, the poller reaches the simulator over the private Docker network at `Telemetry:SimulatorBaseUrl` (`http://simulator-api:8080`); the examples below are service-to-service requests, not browser URLs:

```text
GET http://simulator-api:8080/api/buildings/discovery
```

Discovery returns only `buildingIds`; names, locations, and membership data are not exposed to the M2M client. For each discovered building, the poller requests:

```text
GET http://simulator-api:8080/api/buildings/{buildingId}/controller-snapshot
```

The response is a `BuildingControllerSnapshot` with a persistent, monotonically increasing design `revision` and an authoritative, atomic `controllers` array of `ControllerState` objects. Instrumentation applies the snapshot only if its revision is not older than the last accepted revision. The same revision must have the same controller membership, and a retired ID cannot reappear. Changed HTTP states become events; unchanged states refresh their observation timestamps. There is no request to the old unscoped snapshot or controller-list routes. A timeout, connection failure, HTTP error, malformed response, stale revision, or invalid snapshot does not trigger a compatibility fallback or remove controllers; the poll is reported as unavailable.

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
    labelBoxBkgColor: '#1E293B'
    labelBoxBorderColor: '#60A5FA'
    labelTextColor: '#F8FAFC'
    loopTextColor: '#F8FAFC'
    noteBkgColor: '#1E293B'
    noteBorderColor: '#60A5FA'
    noteTextColor: '#F8FAFC'
    activationBkgColor: '#1E293B'
    activationBorderColor: '#60A5FA'
---
sequenceDiagram
    participant Poller as Instrumentation poller
    participant Simulator
    participant Store as Telemetry store and PostgreSQL
    rect rgb(30, 41, 59)
    Poller->>Simulator: GET /api/buildings/discovery
    Simulator-->>Poller: buildingIds only
    loop Each discovered building
    Poller->>Simulator: GET /api/buildings/{buildingId}/controller-snapshot
    alt Valid authoritative snapshot
        Simulator-->>Poller: revision and controllers
        Poller->>Store: Reconcile membership and states transactionally
    else Other error or invalid snapshot
        Simulator-->>Poller: Failure or invalid response
        Note over Poller,Store: Report HTTP unavailable and retain current state
    end
    end
    end
```

The simulator publishes an authoritative snapshot for each active design and maintains per-building, revisioned, non-reused controller identities. The current APIs and MQTT subscribers use building-scoped paths only; there is no unscoped legacy fallback.

## Persistence

The Instrumentation application owns the `telemetry` schema in the shared PostgreSQL `devices` database. It connects with its separate `telemetry_app` role; the simulator's `control` schema is not its storage. PostgreSQL 18 or later provides the UUIDv7 defaults used for application-owned primary keys. Stable controller and event IDs remain text protocol identities and are scoped by `building_id`. The current schema is version 1 and includes building-scoped keys in its initial definition. A one-shot `telemetry_migrator` initializer creates only an empty schema; runtime startup verifies version 1 and the required objects without applying DDL. Existing incompatible telemetry schemas fail closed. There is no SQLite fallback or SQLite-to-PostgreSQL data import.

The schema stores:

- `telemetry_events` - persisted event history with a UUIDv7 primary key and unique `(building_id, event_id)`
- `controller_latest` - last controller state, keyed by `(building_id, controller_id)`
- `controller_observed` - last successful observation timestamp, keyed by building and controller
- `controller_design_revision` and `controller_authoritative` - per-building accepted snapshot revision and membership
- `controller_tombstones` - retired IDs scoped to a building
- `schema_version` - applied schema version

`controller_observed` and `controller_authoritative` reference the current controller row and are removed with it. Event rows have no controller foreign key, so history remains after a controller is removed. Design revision and tombstones retain reconciliation state independently of current membership and are isolated by building ID.

See the [telemetry ERD](../../database/telemetry/erd.mmd) and [initial schema](../../database/telemetry/001_initial.sql) for the PostgreSQL schema. Every telemetry table has `created_at` and `updated_at` timestamps, defaulting to `clock_timestamp()`; a trigger updates `updated_at` on each row update. Payloads are camelCase `DeviceTelemetry` or `ControllerState` JSON from the shared [Devices.Contracts](../../src/shared/Devices.Contracts/) models. The separate Building Control schema is documented in its [initial schema](../../database/control/001_initial.sql).

The telemetry schema remains a fresh-start version-1 definition: its initializer rejects non-empty unversioned or unsupported schemas and does not reset data. The separate control schema also uses fresh-only initialization; see the [Building Control persistence guide](building-control.md#persistence-and-backup) and [development environment recovery notes](development-environment.md#postgresql-and-fresh-data). Incompatible older or unversioned schemas fail without data loss. Preserve data through a compatible backup and restore; this setup does not migrate SQLite data.

An accepted snapshot removes absent known controllers' latest states and observation timestamps from memory and PostgreSQL, while preserving their historical events. Revision, membership, removals, tombstones, and snapshot state updates are committed together; they are restored on restart. Late MQTT messages for tombstoned IDs are rejected, as are messages for IDs outside established authoritative membership. The in-memory store exposes at most 500 recent events; removal does not delete historical event rows.

On startup, malformed persisted states or events are logged and excluded from the in-memory view without deleting the stored rows. A subsequent valid simulator poll can restore an excluded controller's current state.

## API

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/api/buildings/{buildingId}/telemetry` | Latest states for one building |
| `GET` | `/api/buildings/{buildingId}/telemetry/{controllerId}` | One controller state in one building |
| `GET` | `/api/buildings/{buildingId}/events` | Recent events for one building |
| `GET` | `/api/buildings/{buildingId}/traffic` | Server observation time, history coverage start and up to 500 in-memory observations, oldest first; HTTP observations include nullable `responseTimeMs` |
| `GET` | `/api/buildings/{buildingId}/status` | MQTT and HTTP transport status, per-building `buildingSnapshotAvailable`, and optional sanitized `simulatorHttpSource` origin |

Every route above requires a validated user JWT and at least the building's viewer role; machine tokens are denied. Instrumentation checks access with Building Control using the user's token, caching positive and negative results per user and building for at most 30 seconds. Membership changes can therefore take up to 30 seconds to reach Instrumentation; an unavailable access check fails closed. Nonmembers receive `404`. `/health/live` returns no telemetry and is anonymous. Through the gateway, use `/api/instrumentation/` before the path shown in the table (for example, `/api/instrumentation/buildings/{buildingId}/telemetry`); the site uses this prefix automatically. Direct API callers retain the `/api/*` paths and must send their own bearer token. The Instrumentation poller uses its separate M2M token only for ID-only discovery and the enumerated Building Control snapshot route; browser requests go through the gateway.

## Source tree

```text
src/instrumentation/api/
  Devices.Instrumentation.Web.csproj  API-only process (assembly: Devices.Instrumentation.Api)
  Program.cs                 API setup
  Persistence/
    TelemetryStore.cs        per-building telemetry state and PostgreSQL persistence
    TelemetryStoreRegistry.cs bounded store registry for discovered buildings
  Telemetry/
    InstrumentationM2MTokenProvider.cs  cached simulator:read client-credentials token
    TelemetryApiEndpoints.cs            authenticated API routes
    TelemetrySubscriber.cs   MQTT subscription and HTTP polling
  appsettings.json
  Properties/launchSettings.json
src/instrumentation/ui/
  wwwroot/      site input; bundled and served separately by Devices.Gateway
  frontend/
    main.tsx       React entry point and Material UI theme
    microsite.tsx  shell-hosted dashboard mount
    Dashboard.tsx  dashboard components and rendering
    telemetry.ts   polling, formatting, and dashboard totals
    types.ts       telemetry API types
    localization.en.ts  English browser interface strings
    base.css       dashboard base styles
    styles.css     dashboard-specific layout and responsive styles
```

Shared contracts are in [Devices.Contracts](../../src/shared/Devices.Contracts/).

## Configuration

The API requires `ConnectionStrings:Telemetry`, `Security:Authority` and `Security:Audience`. `Telemetry:MaxBuildings` defaults to 10 and bounds per-building stores. Compose supplies the database connection from the `telemetry_app` password in `.env`, configures the internal `Telemetry:SimulatorBaseUrl`, MQTT host/user/password and `Mqtt:CaCertificatePath`, and the M2M `Auth0:Domain`, `Auth0:InstrumentationClientId` and `Auth0:InstrumentationClientSecret`. The simulator URL must use HTTPS outside Development and Testing because access checks forward user bearer tokens. MQTT defaults to port 8883 and the configured host must match the broker certificate. The M2M client must be authorized for the shared API audience with only `simulator:read`. Never commit credentials. A direct host process needs its own PostgreSQL connection string, Auth0 M2M settings and any desired MQTT credentials; see the [development environment guide](development-environment.md#direct-host-limitations).

## Running and testing

From the repository root, build the local browser assets before running the application directly; the Dockerfile does this automatically:

```powershell
npm ci
npm run build
```

`npm run build` starts with strict TypeScript typechecking. See the [frontend test commands](../README.md#frontend-build-and-tests) for Node-based browser tests.

```powershell
dotnet run --project src/instrumentation/api/Devices.Instrumentation.Web.csproj --urls http://localhost:5093
dotnet test tests/instrumentation/api/Devices.Instrumentation.Tests/Devices.Instrumentation.Tests.csproj
node --import tsx --test tests\instrumentation\ui\instrumentation-localization.test.ts tests\instrumentation\ui\instrumentation-react-telemetry.test.ts
```

The direct `dotnet run` command starts the API only and requires the database, JWT and M2M settings to be configured first; checked-in settings intentionally contain no credentials. It does not serve the browser site. For the full local stack, use the [Compose development environment](development-environment.md).

PostgreSQL-backed instrumentation tests require `INSTRUMENTATION_TEST_CONNECTION_STRING` (`telemetry_app`) and `INSTRUMENTATION_TEST_INITIALIZATION_CONNECTION_STRING` (`telemetry_migrator`) to address the same dedicated database named `devices_instrumentation_test` or `devices_instrumentation_test_*`; the test guard rejects other database names. Do not point either variable at the development or another shared database.

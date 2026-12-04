# Building Control — Project Plan

## Goal

Create a .NET solution that simulates a four-story building's lighting controllers, presents an interactive 3D view, and provides separate instrumentation that reads controller telemetry and reports status and faults.

## Solution layout

```text
devices/
  Devices.slnx
  src/
    accounts/api/
    building-control/api/
    building-control/ui/
    instrumentation/api/
    instrumentation/ui/
    shell/ui/
    gateway/
    shared/
  tests/
    accounts/api/
    building-control/api/
    building-control/ui/
    instrumentation/api/
    instrumentation/ui/
    shell/ui/
    gateway/
    deployment/
    shared/
    test-oidc/
  docs/
    README.md
    plans/
      plan.md
      building-editor-spec.md
      development-environment-spec.md
      accounts-and-sign-in-spec.md
      multi-building-dashboard-spec.md
    technical/
      building-control.md
      building-instrumentation.md
      simulated-device-connector.md
```

## Building model

- New buildings have one empty floor with a controller; the local editor can save 1–10 floors.
- In the optional four-floor template, Floor 1 has Open Workspace, Reception Office and Support Office; Floor 2 has Boardroom and Meeting Office; Floor 3 has Collaboration Space, Project Office and Focus Office; Floor 4 has The Forum.
- Main rooms have 6 strips on Floors 1 and 3, 8 on Floor 2, and 12 on Floor 4, arranged in two rows; each office has one strip.
- Each room has one presence sensor.
- The simulator UI defaults to Floor 3 and its Collaboration Space in the baseline design.

## Architecture and communication

- ASP.NET Core provides both web applications.
- Building Control uses a separate in-process simulated device connector through shared connector contracts; physical-device connectors are not implemented.
- `Devices.Contracts` supplies shared controller, room, sensor, light, fault, telemetry, command, and acknowledgement records.
- The simulator publishes retained MQTT state and accepts MQTT commands.
- The instrumentation application polls the simulator HTTP API using a restricted M2M JWT and can also consume MQTT telemetry; both inputs feed the same telemetry store.
- PostgreSQL 18 or later stores the applications' data in one `devices` database, with separate `control`, `telemetry`, `accounts` and `gateway` schemas and scoped runtime/initialization roles. Application-owned primary keys use PostgreSQL UUIDv7; protocol and stable entity IDs remain separate.
- Instrumentation polls the active design's revisioned controller snapshot to reconcile removals; MQTT cleanup is asynchronous.
- HTTP mutation responses return current authoritative controller state.

![Architecture: the simulator maintains authoritative state, which reaches the instrumentation dashboard through HTTP polling and optional MQTT telemetry.](../assets/diagrams/plan-architecture.svg)

## Original delivery phases

These phases record the original implementation sequence, not outstanding work. The first five are implemented. Hardening is partially complete: revisioning, stale/offline detection, and broker status are implemented; MQTT command replay protection is not.

1. **Foundation:** create the solution, contracts, stable IDs, configuration, and focused tests.
2. **Simulation:** implement controllers, rooms, sensors, light strips, faults, and HTTP mutations.
3. **3D simulator UI:** render the building and provide floor, room, sensor, fault, scenario, and camera controls.
4. **Telemetry:** publish retained MQTT state and command acknowledgements.
5. **Instrumentation:** ingest MQTT and HTTP-polled telemetry, persist state, and render the latest view.
6. **Hardening:** complete replay protection and any remaining resilience work.

## Acceptance criteria

- The initial design's four controllers, 9 rooms, 9 sensors, and 37 light strips have stable IDs.
- Sensor mutations change only the selected room and publish observable state.
- Fault injection and clearing recompute controller and room state correctly.
- Instrumentation remains useful with or without MQTT.
- The baseline 3D view starts with Floor 3 selected and its Collaboration Space open.
- The UI provides a complete non-3D control path.
- English room names and UI text are maintained as localization resources; language selection and other translations are not implemented.
- Changes include focused tests and accurate documentation.

## Implementation decisions

1. **Lights-off behavior:** a working sensor trigger turns on the room's non-faulted lights; a faulted sensor cannot be triggered. Reset clears presence, triggered state, and lights.
2. **Fault scope:** sensor, light-strip, and controller fault targets are supported.
3. **MQTT:** an external broker is configurable; HTTP polling remains active and supports operation without a broker.
4. **3D:** Three.js is bundled locally for the building visualization.
5. **Persistence:** PostgreSQL stores simulator designs and instrumentation latest state and events in separate schemas of one database. The control schema is version 3; telemetry remains fresh-only version 1. Older or unversioned control schemas fail without data loss; no upgrade is provided. This setup does not migrate or import prior SQLite data.
6. **Startup:** The baseline selects Floor 3 and Collaboration Space; edited designs need not contain them.
7. **Occupancy demo:** 1–2 random rooms are occupied per floor, up to the number available.

## Building editor and remaining work

- The [building editor](building-editor-spec.md) uses local building editor/owner roles, with role-authorized read-only loading and local drafts; verified access-token MFA is enforced on protected mutations. It provides revision-checked saves, validation, activation and cleanup. The browser uses the authenticated gateway session; direct API callers need an authorized token. Current editing interactions, including drag-to-move, are implemented; broader accessibility and desktop/mobile verification remain open.
- Walkways and stairs are editable access objects; legacy designs retain generated geometry until edited and saved. They do not guarantee routes from interior doors.
- Automatic backups and periodic activation retry remain unimplemented. The Compose ingress credential and development Auth0 tenant are not production secret storage or a production hosting posture.
- Building Control holds a PostgreSQL advisory owner lease and stops if its lease connection fails. This is fail-stop single-instance protection, not distributed fencing or high availability.
- MQTT command replay protection is not implemented; duplicate command IDs and command timestamps are not tracked.
- Decide whether to add inactivity timers.
- Historical utilization charts are not implemented; decide whether to add them.
- The optional broker-backed MQTT integration tests require Docker and a cached Mosquitto image; they cover disconnected status and retained-state recovery after a broker restart.
- The local Compose broker uses TLS and separate control and telemetry credentials with topic ACLs. External broker deployments still require a separately designed authentication, authorization and certificate-management posture.

## Accounts, sign-in and service split

The service/site split and YARP gateway, invite-only Accounts API and Auth0 OIDC BFF, server-side sessions, session revocation, MFA gates, account audit records, JWT authorization, authenticated M2M polling, append-only control audit records, administration UI, MQTT TLS, multi-building runtimes, building membership, invitations and map dashboard are implemented. Synthetic browser checks and their limitations are described in [dashboard validation](multi-building-dashboard-spec.md#validation-and-acceptance); live authenticated end-to-end validation remains outstanding. See the [accounts and sign-in specification](accounts-and-sign-in-spec.md) for implementation details:

- A new Accounts API with `user_account`, `user_identity`, audit and revocation tables in a versioned `accounts` schema, keyed to sign-in identities by token issuer and subject; the gateway stores encrypted session tickets in the versioned `gateway` schema.
- Auth0 sign-in through the BFF gateway with an HttpOnly session cookie, server-side tickets and token refresh; invite-only account provisioning, Auth0 role-based permissions with one shared API audience, MFA for administrators and protected editor/owner mutations, CSRF, open-redirect protection, and administrator bootstrap are implemented. Role-authorized editor reads and local drafts do not require MFA.
- Each web application is split into a site and an API behind one browser origin on port `5080`; Building Control is at `/building-control/`, Instrumentation at `/instrumentation/`, and port `5081` is retired. The gateway and each API require authentication; APIs also enforce explicit permissions.
- The shell site provides an account dashboard and administrative UI; the MQTT broker uses TLS. Instrumentation polling uses a restricted M2M client, and both account/control audit records have bounded 90-day retention.
- Phase 6 provides a bounded per-building runtime, scoped APIs and telemetry, ID-only M2M discovery, fresh current schemas and a shell building selector.
- Building access permits each user to belong to several buildings as viewer, operator, editor or owner; owners can invite others by email, including people without an account. Invitations expire after 7 days and are accepted from the shell.
- Editors and owners can open building details and the design editor directly; MFA is enforced by the API on protected saves and other privileged mutations. The UI preserves the draft and requires an explicit retry after hosted verification.
- The [multi-building and dashboard specification](multi-building-dashboard-spec.md) documents the implemented runtime and dashboard, with [illustrative UX concepts](../ux/building-dashboard/ux.md); location is optional, CesiumJS renders the map and OpenStreetMap standard street tiles are the default.
- The eight accounts and building-access phases are implemented; see the specifications for remaining validation.

## Agent workflow

Feature work follows:

1. Plan and inspect existing behavior.
2. Implement and add focused tests.
3. Build and test.
4. Run independent code review.
5. Run UX review for user-visible UI changes or documentation describing changed UI behavior.
6. Run security review for security-sensitive changes; otherwise record not applicable with a reason.
7. Fix findings and repeat affected validation/review on the incremental fix diff and impacted dependencies.
8. Confirm documentation and run/test evidence.

Repository instructions live in [AGENTS.md](../../AGENTS.md). Agent profiles live under [.github/agents](../../.github/agents/).
Follow the [bounded agent workflow](../contributing/contributor-guide.md#bounded-agent-workflow) for scoped instruction loading, diff-first handoffs, shared evidence, and local validation exceptions for documentation/instruction-only changes. Full required PR CI remains unchanged.

## Documentation

- [Documentation home](../README.md)
- [Building Control](../technical/building-control.md)
- [Lighting Instrumentation](../technical/building-instrumentation.md)
- [Development environment: setup and recovery](../technical/development-environment.md)

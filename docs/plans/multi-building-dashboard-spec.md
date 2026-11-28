# Multi-building and dashboard specification

**Status: proposed, not implemented.** This specification covers the multi-building prerequisite and the later building dashboard. Identity, building roles, membership and invitations are specified in [accounts and sign-in](accounts-and-sign-in-spec.md#building-access-later-phases). The designs are [static UX concepts](../ux/building-dashboard/ux.md), not a working interface.

## Table of contents

- [Scope and dependencies](#scope-and-dependencies)
- [Multi-building prerequisite](#multi-building-prerequisite)
- [Building dashboard and map](#building-dashboard-and-map)
- [Validation and acceptance](#validation-and-acceptance)
- [Open decisions](#open-decisions)

## Scope and dependencies

The [accounts delivery sequence](accounts-and-sign-in-spec.md#delivery-sequence) remains the shared sequence: phase 6 introduces multiple buildings under existing global permissions; phase 7 adds membership authorization and the building-aware dashboard; phase 8 adds building invitations. The initial phase 4 shell continues to link to the two existing sites. Do not expose a membership-filtered dashboard until phase 7 authorization is available.

Building Control owns buildings and their locations. Accounts owns users; the [building access contract](accounts-and-sign-in-spec.md#building-authorization-in-the-apis) governs the caller's membership, role, MFA and response behavior. Each creator becomes an owner when membership is introduced; the existing seeded building needs the documented owner bootstrap.

## Multi-building prerequisite

The system currently supports exactly one building: [`control.building`](../../database/control/001_initial.sql) has a `singleton_key = 1` constraint, the simulator runs one active design, API routes have no building ID, and telemetry and MQTT topics do not record which building a controller belongs to. Phase 6 must:

- Remove the single-building constraint with a versioned `control` migration that keeps the existing building and its designs.
- Add optional WGS84 latitude and longitude to `control.building`. Both are null or both present; validate latitude in `[-90, 90]` and longitude in `[-180, 180]`, including database constraints. Existing buildings start without coordinates; `(0, 0)` is a valid location. Name and location are building details, separate from the building design.
- Put the building ID in Building Control and Instrumentation routes, for example `/api/building-control/buildings/{buildingId}/controllers` and `/api/instrumentation/buildings/{buildingId}/telemetry`. Building IDs are the existing UUIDv7 `control.building.id` values.
- Run a simulator for each building's active design, with the advisory owner lease and editor revision checks applied separately.
- Add the building ID to telemetry rows and MQTT topics, keeping per-application broker credentials and topic access control lists. Controller IDs are unique only within a building, so identify every controller by `(building_id, controller_id)`: the current `UNIQUE (controller_id)` constraints and the foreign keys referencing them in [`telemetry`](../../database/telemetry/001_initial.sql) become composite, and in-memory simulator and telemetry state is keyed by both values.
- Scope other controller and revision state to a building: `control.controller_mqtt_retained_cleanup` becomes unique on `(building_id, controller_id)`, `control.retired_design_entity_id` and its lookups become unique on `(building_id, external_id)`, and `telemetry.controller_design_revision` becomes one row per building. Simulator, cleanup and Instrumentation revision tracking is per building.
- Allow users with `buildings:create` to create buildings. In phase 6, persist the creator's local `user_account.id` with the building, obtained from a trusted accounts identity lookup for the authenticated caller, never from request data. The seeded building is handled by the existing administrator bootstrap. Before phase 7 enforces membership or the last-owner invariant, migrate every phase 6 building's recorded creator to an owner membership and bootstrap the seeded building's owner; fail visibly and require administrator repair for missing or unresolvable creators. Once phase 7 is in place, create the owner's membership in the same transaction as the building.
- Provide Instrumentation a dedicated machine-only discovery endpoint returning building IDs only, protected by its `simulator:read` M2M permission. It must not return names, locations, roles or membership data. The poller periodically discovers buildings and polls each building-scoped snapshot even when MQTT is unavailable; discovery and polling failures follow the existing transport failure reporting.

Before implementation, further detailed design is needed for runtime resource limits, migration and compatibility, MQTT topic cutover, and how the existing single-building UI selects a building.

## Building dashboard and map

The map and building list arrive with phase 7 membership authorization, not in the initial phase 4 shell. These are proposed UX targets; see the [desktop and mobile designs](../ux/building-dashboard/ux.md).

- On desktop, show a map on the left and searchable buildings on the right. On mobile, show the list first with a map toggle. Selecting a list entry or marker selects the same building and exposes links to its two sites. Search filters markers as well as list entries; if the selected building no longer matches, clear its selection and actions. Clearing the search restores the full list and markers without automatically selecting a building. Map navigation is optional: all buildings and actions remain available through the keyboard-accessible list, including buildings without coordinates.
- Provide **Add building** only to callers with `buildings:create`. For editors and owners, offer **Edit design** in the existing editor and a separate **Edit details** action for name and optional coordinates. Locations are entered as latitude and longitude; do not request the user's device location. Creation works without coordinates. Authorization and MFA are enforced by the API, not the UI.
- The building-list API requires a validated user `user_account_id`, rejects machine tokens, and returns only the caller's authorized buildings: ID, name, optional coordinate pair and role. Use that response for markers. Apply authorization before returning coordinates, and audit building-detail changes as persisted mutations. Location inputs reject non-finite, partial and out-of-range values.
- **CesiumJS is the leading option, not a settled decision.** A 2D-first view supports a future 3D option; evaluate its size, accessibility and performance against a lighter 2D library before implementation. Mapsui is a .NET UI component, not the preferred fit for this React site. Select an imagery provider separately after checking licensing, attribution, costs and privacy.
- Map tile requests can disclose the viewed geographic area and client IP to the provider; tile coverage and zoom can reveal approximate facility locations even when markers are rendered locally. Do not send building names, IDs, membership or exact coordinates to the provider. Before third-party imagery loads, provide a clear notice and user choice, including the list-only alternative. Document the provider's data use and retention before deployment. If tiles, WebGL or the provider are unavailable, explain and offer retry; the building list and navigation remain usable.
- Clearly show loading, no buildings, no search matches, missing locations and errors. Keep pending invitations discoverable on the dashboard after phase 8, including an independently retriable invitation-load failure. Do not display illustrative status or telemetry as live data.

## Validation and acceptance

- Test two buildings with the same controller ID and verify revisions, retired IDs and cleanup in one building cannot affect the other. Test phase 6 creator migration, seeded-building bootstrap and visible failure for missing creators before phase 7 authorization is enabled.
- Test machine discovery and polling of newly created buildings with MQTT unavailable, the discovery endpoint's ID-only response and its authorization boundaries.
- Test authorized list and marker data, machine-token denial, role-gated actions, coordinate pairs and bounds including `(0, 0)`, selection synchronization including filtering out the selection and clearing the search, third-party imagery choice, map failure with a usable list, keyboard navigation, and desktop and narrow-mobile layouts.
- After phase 7, the dashboard provides a list and map of authorized buildings, supports both site links, and remains usable without map data; buildings without coordinates remain visible in the list. Phase 8 adds invitation handling as described in the [accounts specification](accounts-and-sign-in-spec.md#building-invitations).

## Open decisions

- Choose the browser map library and imagery provider after evaluating 2D versus 3D needs, performance, attribution, privacy and cost. No provider or dependency has been selected.

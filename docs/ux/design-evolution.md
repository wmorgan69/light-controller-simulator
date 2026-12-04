# Design evolution

The project grew from two focused lighting applications into an authenticated, multi-building workspace. This page preserves earlier interfaces alongside design explorations and current captures, showing how the experience developed without treating every concept as implemented.

This is a curated comparison, not a dated release timeline. Historical screenshots and superseded concepts are retained as evidence and have not been overwritten with newer designs. For current behavior and limitations, use the linked specifications and technical guides.

## Contents

- [Reading the evidence](#reading-the-evidence)
- [Building Control](#building-control)
- [Lighting Instrumentation](#lighting-instrumentation)
- [A shared building workspace](#a-shared-building-workspace)
- [People and access](#people-and-access)
- [Further reading](#further-reading)

## Reading the evidence

- **Historical screenshot:** an actual capture of an earlier interface, retained as historical evidence rather than current operating guidance.
- **Design concept:** a wireframe or illustration exploring a direction. Its layout, example data and controls are not proof of implemented behavior.
- **Current implementation:** a repository screenshot of the implemented application, not live telemetry.

Select any screenshot to open the full-size image. Captures use different viewports, data and scenarios, so they are not pixel-for-pixel comparisons. The lighting, dashboard and People and access captures use real services and persistence in an isolated test stack with a synthetic administrator and fictional invitation data. None demonstrates live Auth0 password entry, MFA or real invitation email delivery.

## Building Control

### Historical screenshot

The earlier viewer concentrated on a four-floor 3D building, floor selection, scenarios and live status within a dark workspace.

[![Historical Building Control screenshot with dark navigation, a floor list and a four-floor 3D scene.](building-control/main/history/hidef-web-25-11-2026.png)](building-control/main/history/hidef-web-25-11-2026.png)

### Design concepts

- The [desktop wireframe](building-control/main/wireframe-web.svg) and [earlier dark modernization concept](building-control/main/history/hidef-web-24-11-2026.svg) explore hierarchy and navigation; they are not current screenshots.
- The [light workspace concept](building-control/main/workspace-desktop.svg) and [mobile counterpart](building-control/main/workspace-mobile.svg) explore shared light navigation around a dark scene. That broad direction is implemented, but the illustrations are not pixel-exact specifications.
- The [archived editor wireframes](building-control/editor/history/wireframe-web-23-11-2026.svg) and [high-fidelity concepts](building-control/editor/history/hidef-web-24-11-2026.svg) show earlier layouts and a dark theme, not the current light editor. The current implementation includes room resizing and is described in the [editor UI guide](building-control/editor/ui.md).

The [Building Control design guide](building-control/main/design-language.md#proposed-shared-workspace) explains the selected direction and its interaction constraints.

### Current implementation

Shared account and building navigation now surrounds the viewer. Light controls frame the dark 3D scene, keeping the simulation recognizable while fitting it into the wider application. Building selection and design editing also have dashboard entry points rather than relying solely on the viewer. On wide desktop screens, the shell can show Building Control and Lighting Instrumentation together in split view; it closes when the viewport is narrower than `1200px` or the editor opens.

[![Current Building Control screenshot with shared building navigation and light controls surrounding the dark 3D scene.](../assets/screenshots/building-control.png)](../assets/screenshots/building-control.png)

The [current split-view capture](../assets/screenshots/split-view.png) shows both sites side by side. The [current editor desktop](building-control/editor/current-desktop.png) and [mobile](building-control/editor/current-mobile.png) captures show the implemented light editor at 1440px and 390px widths. The earlier [room-resize screenshot](building-control/editor/history/resize-capture-03-12-2026.png) predates the inset grip and removed viewer header, so it remains historical evidence rather than current guidance. The dark-theme editor drawings below are superseded concepts, not screenshots of the current interface.

See the [current viewer interactions](../technical/building-control.md#user-interactions) and [editor workflow](building-control/editor/ux.md) for behavior beyond this snapshot.

## Lighting Instrumentation

### Historical screenshot

The earlier Lighting overview already grouped controller health, faults, lighting activity, occupancy and recent events into a readable monitoring dashboard. This information hierarchy was a foundation to retain, not a new feature of the shared shell.

[![Historical Lighting overview screenshot with four summary cards, controller cards and recent events.](instrumentation/history/hidef-web-22-11-2026.png)](instrumentation/history/hidef-web-22-11-2026.png)

### Design concepts

The [earlier desktop wireframe](instrumentation/history/wireframe-web-23-11-2026.svg), [mobile wireframe](instrumentation/history/wireframe-mobile-23-11-2026.svg), [dimension diagram](instrumentation/history/layout-dimensions-23-11-2026.svg) and [mobile high-fidelity illustration](instrumentation/history/hidef-mobile-23-11-2026.svg) explore the earlier hierarchy without the current traffic panel. They are historical references, not current browser captures.

[![Illustrative traffic-monitor concept with HTTP response-time analytics, a poll-success ring, controller rhythm lanes and observation details.](instrumentation/traffic-monitor-hidef.png)](instrumentation/traffic-monitor-hidef.png)

This traffic-monitor high-fidelity concept introduces the visual direction for the analytics and rhythm map. Its sample percentages, response times, counts and regularly spaced dots are illustrative, not measured telemetry or acceptance evidence. The implementation uses one building-level HTTP lane rather than treating HTTP polls as per-controller measurements; current browser captures below are authoritative for the implemented layout.

### Current implementation

Instrumentation now sits within the shared account and selected-building context. Its core monitoring information remains, while navigation connects it with the building dashboard and controls. The traffic monitor adds a rolling 60-second view of MQTT messages and HTTP snapshot polls, labelled axes and transport/fault/history legend, observation-table filters, pause/resume and expandable interval counts.

[![Current desktop Lighting Instrumentation capture with summary cards, paused traffic analytics and rhythm lanes above lighting activity, controller health and recent events.](instrumentation/current-desktop.png)](instrumentation/current-desktop.png)

[![Current mobile Lighting Instrumentation capture with stacked traffic analytics, locally scrolling charts and stacked controller and event sections.](instrumentation/current-mobile.png)](instrumentation/current-mobile.png)

These 3 December 2026 captures use the current Instrumentation source with real isolated services and a fictional account, at 1440px desktop and 390px mobile widths. The traffic panel is paused at the same observed window in both images; the rest of the dashboard continues refreshing. The current [desktop](instrumentation/wireframe-web.svg) and [mobile](instrumentation/wireframe-mobile.svg) wireframes and [dimension diagram](instrumentation/layout-dimensions.svg) describe this hierarchy schematically.

The traffic monitor shows application observations, not device pings or packet capture. Its history is bounded, and fault markers come from a separate event snapshot; they do not prove fault onset or clearance. The [traffic specification](../plans/instrumentation-traffic-monitor-spec.md) and [instrumentation technical guide](../technical/building-instrumentation.md#dashboard-information-hierarchy) describe current data, stale/offline states and dashboard behavior; those states cannot all be established by a still image.

## A shared building workspace

### Design concepts

The [landing-page concepts](shell/ux.md#proposed-signed-out-landing-page) and [building-dashboard designs](building-dashboard/ux.md) expand the journey beyond either lighting screen: sign in, find a building, then open its controls, instrumentation or authorized management actions.

The map experience evolved from automatic imagery to an explicit, remembered first-use choice: **Load map** or **Use list only**. The [map privacy choice concept](building-dashboard/map-privacy-choice.html) illustrates that direction; it is not a screenshot of the implementation. The existing dashboard snapshot below shows imagery already rendered but cannot establish whether a prior choice was presented.

The [MFA editing concept](building-dashboard/mfa-editing.html) illustrates opening an editable draft immediately and requesting verification only when saving requires it; it is not evidence of a live authentication flow.

The dashboard's [alternative concepts](building-dashboard/concepts/workspace.svg) are explorations, not additional implemented interfaces. The older [navigation-flow wireframe](shell/ux.md#proposed-navigation-flow) is explicitly superseded; it must not be used as current editor or MFA guidance.

### Current implementation

The dashboard adds a searchable, membership-filtered building list and a map for buildings with coordinates. Building creation, sharing and role-based actions make the selected building a shared context rather than a fixed demonstration model. Building rows now distinguish Operational, Fault, Offline, Waiting and unavailable/access states; fault counts describe affected controllers, with offline counts separate.

[![Current building dashboard showing two listed buildings and the selected four-floor marker on the Carrigaline map.](../assets/screenshots/building-dashboard.png)](../assets/screenshots/building-dashboard.png)

The map uses MapTiler imagery with provider and OpenStreetMap data attribution for illustrative Carrigaline, Cork locations. The two listed fixtures share coordinates, so only the selected four-floor marker is visible in these captures. The separate [first-use privacy capture](../assets/screenshots/map-privacy.png) shows the disclosure before imagery loads; the [Layers capture](../assets/screenshots/map-layers.png) and [Satellite view](../assets/screenshots/building-dashboard-satellite.png) show the style choices. The [current signed-out landing capture](../assets/screenshots/landing-page.png) shows the entry experience; the [README gallery](../../README.md#screenshots-and-demo) keeps the current application views together.

## People and access

### Design concepts

The [People and access review](shell/people-access-concepts.md) and [interactive concepts](shell/people-access-concepts.html) compare inline controls, a combined list with Modify, and separate sections with Modify. Option C was selected; the other options remain illustrations, not implemented layouts.

### Current implementation

For building owners, separate Members and Invitations sections distinguish existing access from pending invitations. Modify reveals one member's role and removal controls. The member API provides account IDs and roles, not names or email addresses.

[![People and access members section with one member's Modify controls open.](../assets/screenshots/people-access-members.png)](../assets/screenshots/people-access-members.png)

Members capture (1440 pixels wide): the synthetic owner's Modify controls are open.

[![People and access invitations section with an invitation form and pending invitation.](../assets/screenshots/people-access-invitations.png)](../assets/screenshots/people-access-invitations.png)

Invitations capture (1440 pixels wide): the form and one pending fictional invitation are shown.

These captures use real isolated service responses and persistence, not mocked API responses. The test identity provider handles the fictional invitation; live Auth0 authorization, email delivery, invitation acceptance and role changes are not demonstrated. The [Users & access guide](shell/ux.md#users-access) describes pagination, draft protection and recovery.

## Further reading

The visual changes sit alongside written requirements, implementation and review:

- **Requirements and acceptance criteria:** the [project plan](../plans/plan.md), [building-editor specification](../plans/building-editor-spec.md) and [multi-building specification](../plans/multi-building-dashboard-spec.md) record scope, decisions and remaining gaps.
- **UX/UI exploration:** the [UX reference index](README.md) connects user journeys, wireframes, high-fidelity concepts and design-language guides. Their status labels distinguish selected directions from illustrative or superseded proposals.
- **Implementation and feedback:** the [contributor workflow](../contributing/contributor-guide.md#bounded-agent-workflow) describes validation, independent reviews and corrective iterations. Screenshots illustrate the result; they do not replace those checks.

For the technical journey, see the companion [architectural evolution](../technical/architecture-evolution.md). Use the current [SPA and microsite guide](../technical/spa-shell.md), [Accounts and gateway guide](../technical/accounts-and-gateway.md) and [development-environment guide](../technical/development-environment.md) for implemented contracts and limitations.

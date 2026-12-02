# Design evolution

The project grew from two focused lighting applications into an authenticated, multi-building workspace. This page preserves earlier interfaces alongside design explorations and current captures, showing how the experience developed without treating every concept as implemented.

This is a curated comparison, not a dated release timeline. For current behavior and limitations, use the linked specifications and technical guides.

## Contents

- [Reading the evidence](#reading-the-evidence)
- [Building Control](#building-control)
- [Lighting Instrumentation](#lighting-instrumentation)
- [A shared building workspace](#a-shared-building-workspace)
- [Further reading](#further-reading)

## Reading the evidence

- **Historical screenshot:** an actual capture of an earlier interface, retained as historical evidence rather than current operating guidance.
- **Design concept:** a wireframe or illustration exploring a direction. Its layout, example data and controls are not proof of implemented behavior.
- **Current implementation:** a repository screenshot of the implemented application, not live telemetry.

Select any screenshot to open the full-size image. Captures use different viewports, data and scenarios, so they are not pixel-for-pixel comparisons. Current captures use real services and simulated devices in an isolated test stack with a synthetic administrator; they do not demonstrate live Auth0 password entry or MFA.

## Building Control

### Historical screenshot

The earlier viewer concentrated on a four-floor 3D building, floor selection, scenarios and live status within a dark workspace.

[![Historical Building Control screenshot with dark navigation, a floor list and a four-floor 3D scene.](building-control/main/hidef-web.png)](building-control/main/hidef-web.png)

### Design concepts

- The [desktop wireframe](building-control/main/wireframe-web.svg) and [earlier dark modernization concept](building-control/main/hidef-web.svg) explore hierarchy and navigation; they are not current screenshots.
- The [light workspace concept](building-control/main/workspace-desktop.svg) and [mobile counterpart](building-control/main/workspace-mobile.svg) explore shared light navigation around a dark scene. That broad direction is implemented, but the illustrations are not pixel-exact specifications.

The [Building Control design guide](building-control/main/design-language.md#proposed-shared-workspace) explains the selected direction and its interaction constraints.

### Current implementation

Shared account and building navigation now surrounds the viewer. Light controls frame the dark 3D scene, keeping the simulation recognizable while fitting it into the wider application. Building selection and design editing also have dashboard entry points rather than relying solely on the viewer.

[![Current Building Control screenshot with shared building navigation and light controls surrounding the dark 3D scene.](../assets/screenshots/building-control.png)](../assets/screenshots/building-control.png)

See the [current viewer interactions](../technical/building-control.md#user-interactions) and [editor workflow](building-control/editor/ux.md) for behavior beyond this snapshot.

## Lighting Instrumentation

### Historical screenshot

The earlier Lighting overview already grouped controller health, faults, lighting activity, occupancy and recent events into a readable monitoring dashboard. This information hierarchy was a foundation to retain, not a new feature of the shared shell.

[![Historical Lighting overview screenshot with four summary cards, controller cards and recent events.](instrumentation/hidef-web.png)](instrumentation/hidef-web.png)

### Design concepts

The [desktop wireframe](instrumentation/wireframe-web.svg) and [illustrative mobile layout](instrumentation/hidef-mobile.svg) explore that hierarchy at different sizes. The mobile illustration is a design reference, not a browser capture.

### Current implementation

Instrumentation now sits within the shared account and selected-building context. Its core monitoring information remains, while navigation connects it with the building dashboard and controls.

[![Current Lighting Instrumentation screenshot with shared building navigation, controller health, lighting activity and recent events.](../assets/screenshots/lighting-instrumentation.png)](../assets/screenshots/lighting-instrumentation.png)

The [instrumentation technical guide](../technical/building-instrumentation.md#dashboard-information-hierarchy) describes current data, stale/offline states and dashboard behavior; those states cannot all be established by a still image.

## A shared building workspace

### Design concepts

The [landing-page concepts](shell/ux.md#proposed-signed-out-landing-page) and [building-dashboard designs](building-dashboard/ux.md) expand the journey beyond either lighting screen: sign in, find a building, then open its controls, instrumentation or authorized management actions.

The dashboard's [alternative concepts](building-dashboard/concepts/workspace.svg) are explorations, not additional implemented interfaces. The older [navigation-flow wireframe](shell/ux.md#proposed-navigation-flow) is explicitly superseded; it must not be used as current editor or MFA guidance.

### Current implementation

The dashboard adds a searchable, membership-filtered building list and a map for buildings with coordinates. Building creation, sharing and role-based actions make the selected building a shared context rather than a fixed demonstration model.

[![Current building dashboard screenshot showing a searchable building list and a Carrigaline location on the map.](../assets/screenshots/building-dashboard.png)](../assets/screenshots/building-dashboard.png)

The map uses public OpenStreetMap imagery for an illustrative Carrigaline, Cork location. The [current signed-out landing capture](../assets/screenshots/landing-page.png) shows the entry experience; the [README gallery](../../README.md#screenshots-and-demo) keeps the current application views together.

## Further reading

The visual changes sit alongside written requirements, implementation and review:

- **Requirements and acceptance criteria:** the [project plan](../plans/plan.md), [building-editor specification](../plans/building-editor-spec.md) and [multi-building specification](../plans/multi-building-dashboard-spec.md) record scope, decisions and remaining gaps.
- **UX/UI exploration:** the [UX reference index](README.md) connects user journeys, wireframes, high-fidelity concepts and design-language guides. Their status labels distinguish selected directions from illustrative or superseded proposals.
- **Implementation and feedback:** the [contributor workflow](../contributing/contributor-guide.md#bounded-agent-workflow) describes validation, independent reviews and corrective iterations. Screenshots illustrate the result; they do not replace those checks.

For the technical journey, see the companion [architectural evolution](../technical/architecture-evolution.md). Use the current [SPA and microsite guide](../technical/spa-shell.md), [Accounts and gateway guide](../technical/accounts-and-gateway.md) and [development-environment guide](../technical/development-environment.md) for implemented contracts and limitations.

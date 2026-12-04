# Building Control design language

## Table of contents

- [Scope and units](#scope-and-units)
- [Implementation](#implementation)
- [Color and meaning](#color-and-meaning)
- [Typography](#typography)
- [Layout and responsive dimensions](#layout-and-responsive-dimensions)
- [Layout diagram](#layout-diagram)
- [Components and spacing](#components-and-spacing)
- [Interaction and accessibility](#interaction-and-accessibility)
- [Reference dimensions](#reference-dimensions)
- [Proposed modernization](#proposed-modernization)
- [Proposed shared workspace](#proposed-shared-workspace)

## Scope and units

This is a reference for the current simulator UI, not a new token system or a specification of the illustrative mobile drawing. Current styling comes from the theme and components in [SimulatorApp.tsx](../../../../src/building-control/ui/frontend/SimulatorApp.tsx), the editor's component styles in [BuildingEditor.tsx](../../../../src/building-control/ui/frontend/editor/BuildingEditor.tsx), and [simulator.css](../../../../src/building-control/ui/frontend/simulator.css). Scene content and interactions are described in the [simulator guide](../../../technical/building-control.md#user-interactions).

Dimensions below are CSS values. `rem` depends on the browser's root font size; for example, `1rem` is 16px only when the root font size is 16px. Viewport-height units (`vh`) depend on the viewport, and percentages depend on their container.

## Implementation

The simulator and editor are React components written in strict TypeScript and use Material UI. The [entry point](../../../../src/building-control/ui/frontend/main.tsx) mounts the app; the [simulator](../../../../src/building-control/ui/frontend/SimulatorApp.tsx), [3D scene](../../../../src/building-control/ui/frontend/scene/SceneCanvas.tsx), and [editor](../../../../src/building-control/ui/frontend/editor/BuildingEditor.tsx) compose the current UI. The simulator component defines the MUI theme; component `sx` styles and [simulator.css](../../../../src/building-control/ui/frontend/simulator.css) supply additional styling, including MUI overrides. Three.js remains responsible for the interactive scene rather than rendering through MUI. See the [editor UX guide](../editor/ux.md) for editor tasks and remaining verification.

## Color and meaning

| Use | CSS color |
|---|---|
| Page background / main text | `#f4f7fb` / `#172033` |
| Navigation and status panel | `#ffffff` |
| Control surface / border | `#ffffff` / `#cbd5e1` |
| Selected floor | `#dbeafe` with `#2563eb` inset accent |
| Primary button | `#1d4ed8`; hover `#1e40af` |
| Transport connected / unavailable | `#166534` on `#dcfce7` / `#991b1b` on `#fee2e2` |
| Sensor / faulted sensor / light wiring legend | `#7dd3fc` / `#fca5a5` / `#fcd34d` |
| Scene inspector controls | `#bfdbfe` |

The scene panel uses a radial gradient from `#273449` to `#0d1320`. In the 3D scene, sensor presence is green and a sensor fault is red. A faulted sensor's route is red and dashed, indicating the sensor's state rather than a wire fault; selected rooms use light outlines. Status and faults are also communicated in text or with an icon; do not rely on color alone.

## Typography

The interface uses `system-ui, sans-serif`. Representative explicit sizes:

| Element | Size / weight |
|---|---|
| Main page heading | Material UI `h6`; `1rem` at widths up to `599px` |
| Section headings | Material UI `h6` or `subtitle1` |
| Floor status and occupancy | `.95rem` |
| Body and form labels | Material UI body typography |
| Buttons | Material UI button typography |

## Layout and responsive dimensions

| Viewport | Layout |
|---|---|
| All widths | The simulator workspace is centered at the same `84rem` maximum width as the dashboard and Instrumentation. It has `1.5rem` horizontal gutters, reduced to `1rem` at or below `760px`; the selected-building header aligns its contents to those gutters. |
| Above `760px` | Main grid: `260px` navigation and a flexible scene column inside the workspace; minimum main height `600px`. Scene height is `min(76vh, 850px)` with a `560px` minimum. |
| At or below `760px` | **Floors & scenarios** opens the navigation drawer. Transport status can wrap onto the next row. Scene height is `72vh` with a `620px` minimum. |
| At or above `1200px` | The shell offers **Split view** from either site, showing Building Control and Instrumentation in equal-width side-by-side panes for the selected building. The split Control pane uses its floor/scenario drawer and the Instrumentation pane adapts its grids to the narrower column. |

Split view is closed automatically if the viewport becomes narrower than `1200px` or the Building Control editor opens. The shell announces either closure and restores focus to the remaining site's heading when focus was in the pane that is removed. A [current split-view capture](../../../assets/screenshots/split-view.png) shows the wide-desktop layout.

Navigation and status-panel padding is `1rem`, reduced to `.75rem` for the status panel at narrow widths. The selected-building header places a divider below the title and subtitle, above its actions. Scene overlays are inset `1rem`, or `.75rem` at the narrow breakpoint. The live-status panel spans the simulator workspace, while its minimum-`620px` table scrolls horizontally within a keyboard-focusable, named region instead of widening the page.

## Layout diagram

![Earlier dimensioned simulator layout concept showing a desktop navigation column and narrow stacked navigation.](history/layout-dimensions-23-11-2026.svg)

The diagram is an earlier schematic and does not reflect the current drawer or column width. The inspector appears within the scene when a room is selected.

## Components and spacing

| Component | Current dimensions |
|---|---|
| Floor and scenario button gaps | `.4rem` |
| Controls | Material UI controls use the light workspace theme and a `12px` base shape radius |
| Room inspector | Width `min(350px, 100%)`; two control columns |
| Inspector close button | Minimum `44px × 44px` |
| Inspector controls | Material UI checkboxes and labels |
| Live-status table | Minimum width `620px`; locally horizontally scrollable |
| Accessible-control fields | Maximum width `420px` |
| Buttons | Minimum height `44px` |

## Interaction and accessibility

- Buttons expose selected floor state and have a visible `2px` focus outline with a `2px` offset. Disabled actions use separate muted colors and remain unavailable until mutation access is confirmed.
- The selected-building header shows the building name and **Building Control · Simulated connection**, with MQTT/HTTP transport status. The live viewer includes an underlined navigation link to Instrumentation in single view; that link is omitted in split view and while **Edit design** is open. **Edit design** is a separate dashboard destination, not a viewer action. Loading the viewer must not display a proactive editor MFA warning. The connector label describes the simulated source separately from transport status. The standalone fallback toolbar retains the site title and connection label. At `760px` and below **Floors & scenarios** opens floor and scenario navigation. Escape closes the drawer; editor exit preserves appropriate navigation and focus.
- The selected room inspector exposes presence and sensor-fault controls. Accessible controls also allow choosing a room to trigger or reset its sensor, selecting a floor, and injecting or clearing faults without 3D hit testing.
- Initial labels show "Loading floors..." and "Checking MQTT...". An empty successful building view reports that no controllers are configured. Transport status reports "MQTT connected", "MQTT unavailable · HTTP active", or "Transport status unavailable". A failed initial load reports that the floor list is unavailable and displays a building-state error.
- The controller view refreshes every five seconds. Successful mutations use their returned controller state directly; when a later full refresh fails, a warning identifies the last full snapshot time and notes that successful local changes may be newer.
- Scenario controls announce when an update is in progress and when it completes. If the 3D renderer or scene fails, a persistent warning includes a retry action and directs users to the accessible controls.
- Errors and stale-snapshot warnings are textual; the scene has a descriptive accessible label. Sensor fault animation respects reduced-motion preferences, and multi-touch orbit/pan gestures do not select a room.
- These values describe existing styling, not a claim that every control or color combination meets a particular accessibility standard.

## Reference dimensions

These are intrinsic asset canvas sizes, not viewport requirements or CSS breakpoints:

| Reference | Width × height |
|---|---|
| [Desktop wireframe](wireframe-web.svg) | `1200 × 960` SVG units |
| [Mobile wireframe](wireframe-mobile.svg) | `390 × 1630` SVG units |
| [Historical desktop screenshot](history/hidef-web-25-11-2026.png) | `1440 × 1100` pixels |
| [Earlier desktop high fidelity](history/hidef-web-24-11-2026.svg) | `1400 × 900` SVG units |
| [Earlier mobile high fidelity](history/hidef-mobile-23-11-2026.svg) | `390 × 1960` SVG units |

The proposed images are illustrative designs, not browser captures. The mobile image includes a separate drawer-open example.

## Proposed modernization

The earlier proposed direction borrowed simple navigation, rounded surfaces and clear hierarchy while keeping a dark theme. The current workspace instead uses light surfaces around the dark scene. The simulator has a Material UI toolbar, textual connection and design status, a desktop sidebar and a mobile drawer. The images remain illustrative: visual details, status placement and other elements can differ from the implementation.

## Proposed shared workspace

![Desktop viewer concept using light shared navigation and controls around a dark sample 3D scene, without an editor action or proactive MFA notice.](workspace-desktop.svg)

![Mobile viewer concept stacking light controls and a dark sample 3D scene, without an editor action or proactive MFA notice.](workspace-mobile.svg)

This direction surrounds the dark scene; the illustrations are examples, not live data. The mobile **Floors & scenarios** control opens the navigation drawer, including reset and occupancy-demo actions. The dashboard's **Edit design** action opens the editor directly; the viewer itself does not invite editing or display an MFA warning on entry. Protected mutations still surface real authorization failures when attempted. Authorized local editing needs no challenge; saving, activation and mutating recovery retain server-side MFA enforcement. Authorization, focus and uncertain-save recovery remain in place.

Floor status, scene errors, stale data and mutation feedback remain readable in text; the non-3D controls remain available. Actual status details, icon labels, keyboard access and contrast require continued verification.

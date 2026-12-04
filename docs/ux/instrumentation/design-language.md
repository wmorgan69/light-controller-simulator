# Lighting Instrumentation design language

## Table of contents

- [Scope and units](#scope-and-units)
- [Implementation](#implementation)
- [Current high-fidelity references](#current-high-fidelity-references)
- [Color and meaning](#color-and-meaning)
- [Typography](#typography)
- [Layout and responsive dimensions](#layout-and-responsive-dimensions)
- [Layout diagram](#layout-diagram)
- [Components and spacing](#components-and-spacing)
- [Interaction and accessibility](#interaction-and-accessibility)
- [Reference dimensions](#reference-dimensions)

## Scope and units

This is a reference for the current instrumentation UI, not a new token system. The authoritative values are in [base.css](../../../src/instrumentation/ui/frontend/base.css) and [styles.css](../../../src/instrumentation/ui/frontend/styles.css); telemetry and state semantics are described in the [instrumentation guide](../../technical/building-instrumentation.md#dashboard-information-hierarchy).

Dimensions below are CSS values. `rem` depends on the browser's root font size; for example, `1rem` is 16px only when the root font size is 16px. Percentages depend on the containing element.

## Implementation

The dashboard is a React application written in strict TypeScript and uses Material UI for its theme and Paper surfaces. The [entry point](../../../src/instrumentation/ui/frontend/main.tsx) mounts [Dashboard.tsx](../../../src/instrumentation/ui/frontend/Dashboard.tsx). The current layout and responsive styles are split between the [base stylesheet](../../../src/instrumentation/ui/frontend/base.css) and [dashboard stylesheet](../../../src/instrumentation/ui/frontend/styles.css); the Vite bundle includes both. These CSS values describe the current screen rather than a new MUI design-token system.

## Current high-fidelity references

![Current desktop Instrumentation dashboard with four summaries, paused traffic analytics, building HTTP response time and poll reliability, controller rhythm lanes, lighting activity and recent events.](current-desktop.png)

![Current narrow-mobile Instrumentation dashboard with two-column summaries, vertically stacked traffic analytics, locally scrolling charts, controller cards and recent events.](current-mobile.png)

These are full-page browser captures of the current Instrumentation source at `1440 x 1000` and `390 x 844` viewports, taken on 3 December 2026. A freshly built Instrumentation bundle was served in the capture browser over isolated real API, PostgreSQL and MQTT services; no telemetry responses were mocked. Both captures show the same paused traffic window and a fictional test account: four online controllers, one current sensor fault, six lights on and one occupied room. Pause freezes the traffic panel, not the rest of the dashboard. The response times describe this local fixture, not production performance; a current fault does not guarantee a fault marker appears in the available event history.

The [earlier mobile illustration](history/hidef-mobile-23-11-2026.svg) and [earlier desktop screenshot](history/hidef-web-22-11-2026.png) are historical, not current visual guidance. The [traffic monitor concept](traffic-monitor-hidef.png) remains an illustrative design direction, distinct from these implementation captures.

Table filters follow the detail disclosures and affect only the uncollapsed observations table or its empty state, not the rhythm map.

## Color and meaning

| Use | CSS color |
|---|---|
| Page background / primary text | `#f5f7fb` / `#17243a` |
| Cards / border | `#fff` / `#e9edf3` |
| Muted text / line token | `#748197` / `#e7ebf2` |
| Teal / green accent | `#139b88` / `#2a9d77` |
| Red / amber / blue accent | `#df5d64` / `#e6a739` / `#6386d9` |
| Lighting activity on / off / faulted | `#e9b64e` / `#64748b` / `#df5d64` |
| Healthy status pill text / background | `#17684d` / `#eaf6f0` |
| Faulted status pill text / background | `#a3313a` / `#fff0f0` |
| Offline or unknown pill text / background | `#536176` / `#f0f2f6` |

Summary-card accents map to controllers online (teal), active faults (red when nonzero, green when zero), lights on (amber), and occupied rooms (blue). Fault and health states also have text. The fixture fault count is distinct from the total device-fault count.

## Typography

Body text uses `"DM Sans", "Segoe UI", sans-serif`; headings use `Manrope, "Segoe UI", sans-serif`. These are font stacks: appearance depends on fonts available to the browser. The summary value and floor badge use `Manrope, sans-serif`.

| Element | Size / weight |
|---|---|
| Page title | `clamp(1.65rem, 3vw, 2rem)` |
| Section heading | `1.06rem` |
| Eyebrow | `.8rem`, `700`, `.12em` letter spacing |
| Summary label / value / note | `.875rem` / `1.82rem` / `.875rem`; value weight `800` |
| Floor heading / controller ID / room name | `1rem` / `.875rem` / `.875rem`; the full ID wraps |
| Status pill | `.875rem`, weight `700` |
| Event title / time / controller ID | `.875rem` |
| Mobile summary value at or below `760px` | `1.55rem` |

## Layout and responsive dimensions

| Viewport | Layout |
|---|---|
| All widths | Main dashboard uses the same centered `84rem` maximum workspace as Building Control and the shell dashboard. Horizontal gutters are `1.5rem`, reduced to `1rem` at or below `760px`; the top bar content aligns to the same gutters. |
| Above `1050px` | Four summary columns; two controller columns; dashboard has a flexible primary column and `330px` events column. |
| At or below `1050px` | Events column becomes `290px`; controllers stack into one column. |
| At or below `760px` | Two summary columns; dashboard and controllers stack; events lose sticky positioning. |
| At or below `420px` | Parent brand text is hidden; activity heading stacks; room information takes a full row so names and fixture markers can wrap. |

The page has no fixed minimum width; its layout accommodates a `320px` viewport even when a vertical scrollbar reduces the available content width. The standalone top bar is `66px` high; at or below `760px` it has automatic height and a `58px` minimum. Shared shell and building headers are separate and may wrap. The desktop dashboard gap is `1.25rem`; the mobile single-column gap is `1.1rem`.

The full-width traffic panel precedes the activity/controller and recent-events grid. Its two metric cards stack into one column at or below `420px`. Its response-chart and reliability columns use `minmax(0, 3fr) minmax(15rem, 1fr)` above `760px`, then stack. The response graph has a `45rem` minimum width and the rhythm map a `47rem` minimum width inside their own labelled scroll regions; neither should widen the page.

## Layout diagram

![Current dimensioned Instrumentation layouts with full-width traffic analytics before the lower dashboard grid, four desktop or two mobile summary columns, and chart-local horizontal scrolling.](layout-dimensions.svg)

The diagram and current [desktop](wireframe-web.svg) and [mobile](wireframe-mobile.svg) wireframes are schematic, not to scale. Dimensions are CSS values, not fixed screenshot measurements. Earlier [dimension diagram](history/layout-dimensions-23-11-2026.svg), [desktop wireframe](history/wireframe-web-23-11-2026.svg) and [mobile wireframe](history/wireframe-mobile-23-11-2026.svg) are preserved as history; they omit the current traffic panel.

## Components and spacing

| Component | Current dimensions |
|---|---|
| Summary cards, panels, controller cards | `14px` radius, `1px` border |
| Summary card | Minimum height `122px`, padding `1.05rem 1.2rem`, accent stripe `3px` |
| Mobile summary card | Minimum height `106px`, padding `.85rem .95rem` |
| Panel | Padding `1.25rem 1.4rem` |
| Controller cards | Padding `1rem 1.05rem .95rem`; `.85rem` at or below `420px` |
| Controller grid gap | `.85rem` |
| Floor badge | `39px × 39px`, `11px` radius |
| Lighting activity bar | `13px` high, `99px` radius |
| Room row | Minimum height `38px` |
| Fixture marker | `13px × 5px`, `3px` radius, `3px` gap |
| Events list | Maximum height `740px`, or `400px` at or below `760px`; scrolls vertically |
| Traffic tables | Minimum width `40rem` inside a labelled horizontal scroll region, preserving readable columns on narrow screens |

## Interaction and accessibility

### Traffic monitor design reference

![Illustrative traffic monitor with a building-level HTTP response-time chart, poll reliability summary, paired controller heartbeat and MQTT-message rhythm lanes, fault markers and observation details.](traffic-monitor-hidef.png)

This high-fidelity concept uses illustrative data and is not a screenshot of the running interface. The live response-time chart measures one building-level snapshot request, not latency per controller. Example values and controller states in the concept are not authoritative.

### Behavior

- In single view, the building header presents Open Building Control as an underlined navigation link; it is hidden in split view.
- Healthy, faulted, offline, and unknown controller states use labels as well as color. Empty-state panels have their own dashed border and text.
- Before data arrives, the connection status says "Waiting for telemetry". A successful refresh with no controllers shows "Waiting for simulator telemetry" and a controller waiting message. If the instrumentation API cannot be loaded, the connection status displays "Instrumentation API unavailable" with a red dot, and the summary, activity, controllers, and events show textual unavailable messages.
- Browser refresh batches time out after five seconds, including response-body reads, without overlapping polls. API errors and timeouts clear live values and announce automatic retries. If neither MQTT nor HTTP fallback is available, the connection status is unavailable rather than green/reporting; a notice identifies all cached values as last observed and controller pills use neutral last-observed labels.
- The traffic monitor is a full-width panel beneath the summary cards. Two compact summary cards show observed poll reliability and median response time. Its 60-second analytics pair a building-level HTTP snapshot response-time graph with a circular poll-success summary and a rhythm map; response time is not measured separately per controller. The rhythm map displays observed HTTP polls as dots in a single building-level lane, and heartbeat and other-message dots in labelled paired controller lanes. The concept's regularly spaced dots are illustrative, not fabricated to fill quiet lanes. Guide lines do not imply continuous activity or status; statuses come from independently refreshed snapshots. Heartbeats indicate simulator publication, not an individual device ping. The 60-second window is not the polling interval. The median uses available response-time samples only; incomplete history is identified and an unknown rate is not shown as zero. Detailed chart explanations are available through a keyboard-accessible disclosure, while expandable tables provide individual response-time samples and one- and five-second counts. Missing traffic coverage is shaded, not shown as zero. The chart scrolls as snapshots arrive, and reduced-motion preferences disable transitions. Pause freezes the traffic, fault-history and controller-status views while the rest of the dashboard continues updating.
- Failure icons indicate distinct fault IDs first seen in available controller-event history, not HTTP failures or necessarily new faults. Light-bulb icons mark observed changes from vacant to occupied between consecutive available room snapshots; first observations without a known prior state are not marked. Missing history can hide presence changes, and potentially truncated controller IDs are excluded from the comparison. Nearby observations of the same kind share an icon at the earliest time, with individual details in its label and the tables. Fault counts remain separate from HTTP errors. The panel shows the event-history request time using the browser clock and warns that the history may lag traffic. If event history is unavailable, the panel identifies that state instead of claiming no faults or presence changes.
- Traffic is application telemetry, not a network packet capture. The panel distinguishes waiting, unavailable, live, and paused states and never invents byte rates. Filters and pause are keyboard-operable; transport status is labelled in text. The transport indicators stack on narrow screens while the table scrolls within its own labelled region.
- On narrow screens the response-time graph and rhythm map scroll within their labelled regions with a horizontal-scroll hint; there is no page-level horizontal overflow. Traffic state changes are announced politely.
- The dashboard separately shows HTTP polling availability and the configured, sanitized simulator origin when reported. Missing or null origins are labelled not reported, and an API failure marks the source and polling state unavailable. MQTT and HTTP polling can both contribute.
- Fixture fault counts and strip IDs appear as visible text and in each fixture summary's accessible name, independently of controller fault records. The lighting legend uses `1rem` labels in `#536176` against white (contrast approximately 6.3:1).
- Off-state lighting segments and legend dots use `#64748b`, distinguishing them from the pale track and white background; counts and labels also identify each state.
- Controller cards give the floor the heading and show the full, wrapping controller ID beneath it. The recent-events count states how many of the current snapshot are shown; a keyboard-accessible button reveals or collapses additional available events without requesting older history.
- Room names can wrap; fixture markers wrap beneath room information at narrow widths. The dashboard does not invent energy, cost, or historical-utilization metrics.
- The activity-bar width and controller-card hover use transitions; the reduced-motion media query reduces transition duration and disables smooth scrolling.
- These values describe existing styling, not a claim that every control or color combination meets a particular accessibility standard.

## Reference dimensions

These are intrinsic asset canvas sizes, not viewport requirements or CSS breakpoints:

| Reference | Width × height |
|---|---|
| [Current desktop capture](current-desktop.png) | `1440 × 4021` pixels |
| [Current mobile capture](current-mobile.png) | `390 × 6848` pixels |
| [Desktop wireframe](wireframe-web.svg) | `1200 × 1440` SVG units |
| [Mobile wireframe](wireframe-mobile.svg) | `390 × 2160` SVG units |
| [Layout dimensions](layout-dimensions.svg) | `1200 × 1540` SVG units |
| [Historical desktop screenshot](history/hidef-web-22-11-2026.png) | `1380 × 1458` pixels |
| [Traffic monitor design reference](traffic-monitor-hidef.png) | `1024 × 1536` pixels |
| [Historical mobile illustration](history/hidef-mobile-23-11-2026.svg) | `390 × 1680` SVG units |

The current captures are full-page images, so their pixel heights exceed their viewport heights. Historical illustrations and the traffic concept may simplify content or differ from the running UI.

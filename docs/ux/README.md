# UX design references

The static, non-interactive references below are not live telemetry. The simulator modernization images are earlier design concepts, not screenshots of the current application. Building editor and Instrumentation desktop and mobile references are current implementation captures. Scroll to see the full mobile designs.

The [design evolution](design-evolution.md) compares historical screenshots, design concepts and current implementation captures, with explicit labels for each.

| Application | Desktop wireframe | Mobile wireframe | Desktop visual reference | Mobile visual reference |
|---|---|---|---|---|
| Building Control | [SVG](building-control/main/wireframe-web.svg) | [SVG](building-control/main/wireframe-mobile.svg) | [Historical SVG](building-control/main/history/hidef-web-24-11-2026.svg) | [Historical SVG](building-control/main/history/hidef-mobile-23-11-2026.svg) |
| Building editor | [Historical SVG](building-control/editor/history/wireframe-web-23-11-2026.svg) | [Historical SVG](building-control/editor/history/wireframe-mobile-23-11-2026.svg) | [Current PNG](building-control/editor/current-desktop.png) | [Current PNG](building-control/editor/current-mobile.png) |
| Lighting Instrumentation | [Current SVG](instrumentation/wireframe-web.svg) | [Current SVG](instrumentation/wireframe-mobile.svg) | [Current PNG](instrumentation/current-desktop.png) | [Current PNG](instrumentation/current-mobile.png) |

Files in `history/` folders use a `-DD-MM-YYYY` filename suffix for the original asset's first Git commit date, following its original path and renames. The suffix is not the archive-move date or a claim that the historical design remains current. Active references keep stable, undated names.

The [building dashboard UX concepts](building-dashboard/ux.md) illustrate desktop and mobile layouts for the implemented multi-building shell. Their map and building data are illustrative, not screenshots.

The [People and access review](shell/people-access-concepts.md) compares [three interactive building-access concepts](shell/people-access-concepts.html). They are proposals using fictional data, not implemented behavior.

The approved [building editing verification design](building-dashboard/mfa-editing.md) includes an [interactive MFA concept](building-dashboard/mfa-editing.html): open and change an authorized local draft immediately, reuse existing MFA on Save, and verify only when proof is missing. Verification preserves the same-account draft and requires another explicit Save. It does not perform authentication or prove live tenant behavior.

The [signed-out landing page](shell/ux.md#proposed-signed-out-landing-page), [building forms](building-dashboard/ux.md#form-design) and [light Building Control workspace](building-control/main/design-language.md#proposed-shared-workspace) are implemented; their static concepts are illustrative, not screenshots.

The [sign-in and building navigation wireframe](shell/ux.md#proposed-navigation-flow) is a superseded proposal; the [building forms and recovery flow](building-dashboard/ux.md#form-and-recovery-flow) describes the current design.

## Design language

The [repository instructions](../../AGENTS.md) direct UI work to these guides; the [UX reviewer](../../.github/agents/ux-reviewer.agent.md) assesses changed UI against the shared targets.

- Both applications use React with strict TypeScript and Material UI; the [frontend build and test commands](../README.md#frontend-build-and-tests) cover the Vite bundles served by ASP.NET Core.
- [Shared design language](design-language.md) - baseline targets for new and changed interfaces across both apps.
- [Shell and account management](shell/ux.md) - sign-in, account states, building selection and administrator flows.
- [Building Control](building-control/main/design-language.md) - colors, typography, layout, controls, and responsive dimensions.
- [Lighting Instrumentation](instrumentation/design-language.md) - colors, typography, dashboard components, and responsive dimensions.

The [historical Building Control screenshot](building-control/main/history/hidef-web-25-11-2026.png) preserves the earlier dark workspace. The [current overview](../assets/screenshots/building-control.png) and [selected-floor screenshot](../assets/screenshots/building-control-selected-floor.png) show the simulated connection. The archived simulator mobile image includes a separate drawer-open example. The archived editor concepts show the plan and properties; they are not screenshots of the current application.

Current implementation captures complement those concepts: [Split view](../assets/screenshots/split-view.png) shows Building Control and Lighting Instrumentation side by side on a wide desktop. The [editor desktop](building-control/editor/current-desktop.png) and [editor mobile](building-control/editor/current-mobile.png) captures show the current interface; the earlier [room-resize screenshot](building-control/editor/history/resize-capture-03-12-2026.png) is retained as historical evidence. Split view is available from either site at widths of at least `1200px`; it closes when the viewport becomes narrower or the editor opens. The [Building Control design guide](building-control/main/design-language.md#layout-and-responsive-dimensions) and [editor UX guide](building-control/editor/ux.md#editing-tasks) describe the behavior.

The [chaptered demos](../demo.html) cover test-OIDC sign-in, creating/activating a one-room studio and a four-floor community template, dashboard maps, split-view presence/faults and traffic pause/resume. The editor walkthrough creates a warehouse, two offices and ten lights (eight warehouse lights and one per office), then drag-resizes the warehouse from 14 × 8 m to 16 × 10 m, demonstrates Undo/reselect and Redo/reselect, saves/activates and inspects 3D. Door and walkway creation are not shown. **Create building and open editor** opens the new draft; dashboard-launched **Exit editor** returns to the dashboard.

See the [simulator guide](../technical/building-control.md#user-interactions) and [instrumentation guide](../technical/building-instrumentation.md#dashboard-information-hierarchy) for current behavior, loading and error states, and accessibility details.

## Building editor

- [Specification](../plans/building-editor-spec.md) - current behavior, persistence, access limits, and remaining gaps.
- [UX design](building-control/editor/ux.md) - current tasks, flows, accessibility, and remaining work.
- [UI design](building-control/editor/ui.md) - current layout and dimensioned desktop and mobile design targets.

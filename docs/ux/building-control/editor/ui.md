# Building editor UI

The editor uses the simulator's light workspace theme around a dark SVG floor plan and labelled forms. The wireframes and high-fidelity drawings below are earlier design concepts, not screenshots; see the [current resize capture](../../../assets/screenshots/building-editor-resize.png), [editor specification](../../../plans/building-editor-spec.md) and [UX flow](ux.md) for implemented behavior and limitations.

## Table of contents

- [Visual direction](#visual-direction)
- [Layout wireframes](#layout-wireframes)
- [Proposed high-fidelity designs](#proposed-high-fidelity-designs)
- [Dimensions and components](#dimensions-and-components)
- [States and accessibility](#states-and-accessibility)
- [Validation and remaining work](#validation-and-remaining-work)

## Visual direction

The React and strict TypeScript editor component uses Material UI controls and follows the simulator's light workspace theme, with a dark plan viewport. Its current styles are part of the simulator's [frontend stylesheet](../../../../src/building-control/ui/frontend/simulator.css). The plan is schematic: connections represent logical associations, not verified cable routes or electrical compliance. See the [shared design language](../../design-language.md) and [main simulator design guide](../main/design-language.md) for broader visual and accessibility targets.

## Layout wireframes

![Desktop editor wireframe showing header, floor navigation, toolbar, plan and properties panel, with target column and spacing dimensions.](wireframe-web.svg)

![Mobile editor wireframe showing header, floor selector, toolbar, plan, item list and properties in a vertical stack, with target spacing and control dimensions.](wireframe-mobile.svg)

These static illustrations are not current browser captures or fixed measurements. Desktop is illustrated at `1200px` and mobile at `390px`; controls and workflow can differ from the wireframes.

## Proposed high-fidelity designs

![Proposed desktop editor with icon tools, floor plan, item list and properties.](hidef-web.svg)

![Proposed mobile editor with icon tools, floor plan, item list and properties.](hidef-mobile.svg)

These illustrations are design targets, not screenshots. The editor uses a Material UI icon-only toolbar for select, move, room, door, light, walkway and stairs tools; save remains prominent and secondary actions remain accessible. The current three-column editor stacks on smaller screens and retains its forms.

Existing items can be dragged in select or move mode, with a snapped preview, Escape cancellation and one undoable edit. An invalid drop stays in the editor with a validation message. Click-to-place and labelled item-list and property-form paths remain available; dragging new items from a palette is not implemented. Icons have accessible names and tooltips, with the active tool also shown in text. Selected state is indicated, and status and errors remain textual.

## Dimensions and components

| Element | Current implementation |
|---|---|
| Entry | The dashboard's **Edit design** link opens the selected building's editor directly for an authorized editor or owner. The separate **Building Control** link opens the live viewer, without an editor header action or proactive MFA notice. |
| Layout | The editor remains inside the shared `84rem`-maximum workspace, with `1.5rem` horizontal gutters (`1rem` at or below `760px`). Three columns at wider widths contain building/floor controls, plan, and item list/properties; regions stack at `900px` and below without extending past the workspace. |
| Spacing | The editor uses Material UI spacing of `1` below the `sm` breakpoint and `2` from `sm` upward (normally `8px` and `16px`); the layout gap is spacing `2` at all widths. |
| Controls | The plan has named icon toggle buttons for select, move and placement tools, zoom and pan controls, and a selected-item label, clear-selection and delete actions. Actions wrap and include icons; editor action buttons use a `44px` minimum height. Undo/redo use session history. |
| Plan | A labelled SVG group shows rooms, fixtures, rectangular doors, box-shaped controller and connections. Room labels are clipped to their rooms; full names remain in the item list and selection label. Select or move mode supports dragging existing items and a selected room's bottom-right resize handle. Dragging resizes from the fixed top-left corner with a snapped preview; click, tap, Enter or Space on the handle focuses its width property. Choose Select, then Clear selection to remove the handle and reach overlapping items; plan tools supplement the item list and property forms. |
| Properties | Labelled forms edit building and item properties; an item list exposes selection without relying on the plan. |
| Status | Text reports unsaved changes and highlights pending or failed cleanup; expandable details provide activation, saved/running revisions and cleanup counts. The simulator header also summarizes activation and cleanup with expandable details. |

Resizing keeps the room's top-left corner fixed, snaps dimensions to the `0.5m` plan grid, enforces a `1m` minimum and building bounds, and leaves room fixtures in place. A resize is rejected if it would leave a sensor or light outside the room or a door off its boundary. These CSS values describe the implementation, not a guarantee of responsive or accessibility conformance. Walkways and stairs are editable illustrative objects; they do not guarantee routes from interior doors.

## States and accessibility

The editor displays loading, persistence, invalid-save, conflict, activation and cleanup feedback in text. A conflict disables edits and offers recovery or export; unavailable undo/redo actions are disabled. Invalid pending values are included in a marked recovery export rather than silently discarded.

Authorized local editing does not require MFA. A protected save reuses valid proof or offers hosted verification when proof is missing; the same-account draft survives, and verification never saves automatically. The user reviews the draft and explicitly saves again. Exiting a dashboard-launched editor returns to the dashboard with the building selected and focuses the route region. A direct editor URL without the dashboard return marker still restores the live workspace and focuses its building heading. See [save and exit](ux.md#save-and-exit) for recovery and confirmation behavior.

The intended standard remains semantic controls, visible focus, meaningful labels, keyboard-operable list and forms, and non-color status indicators. Precise placement must not depend solely on pointer or 3D interaction. Verify actual focus, contrast, announcements, field-error correction and interaction parity rather than inferring compliance from the palette or wireframes.

## Validation and remaining work

Continue accessibility and responsive verification, including both sides of the layout breakpoint, zoom, keyboard operation and error/confirmation states. Authenticated gateway access is implemented; the current Compose stack remains a local development deployment, not production hosting. See the [development environment](../../../technical/development-environment.md) for deployment boundaries and Auth0 setup.

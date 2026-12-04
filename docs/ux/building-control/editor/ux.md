# Building editor UX

The local editor is implemented; this guide distinguishes current behavior from remaining verification targets. The [editor specification](../../../plans/building-editor-spec.md) describes validation, persistence and access limits.

## Table of contents

- [Goals](#goals)
- [Entry and navigation](#entry-and-navigation)
- [Editing tasks](#editing-tasks)
- [Save and exit](#save-and-exit)
- [Feedback and accessibility](#feedback-and-accessibility)
- [Responsive behavior](#responsive-behavior)
- [Editing experience](#editing-experience)
- [Remaining work](#remaining-work)

## Goals

- Separate editing a building design from live presence and fault controls.
- Make floor, tool, selection, unsaved edits, activation and cleanup understandable.
- Provide both a visual plan and a keyboard-operable item list and forms for essential tasks.

## Entry and navigation

Choose **Edit design** on the selected dashboard building to open the floor-plan editor directly. There is no intermediate **Open building editor** confirmation. The separate **Building Control** action opens the live viewer, without an editor header action or a proactive MFA warning. In Compose, both destinations use the gateway and selected building; editor or owner authorization is required to load and change a design locally.

The dashboard's **Create building and open editor** action also opens the editor directly after creation. Both dashboard entry paths carry `returnTo=dashboard`; **Exit editor** returns to the dashboard with that building selected. A direct editor URL without that marker returns to Building Control instead.

Loading an authorized read-only saved design does not require MFA, reconcile pending saves or advance a revision. Loading failure has retry and return controls. An explicit save, activation, cleanup retry or recovery mutation still requires server-authorized MFA. Valid login MFA is reused; missing proof initiates hosted verification from the protected interaction, preserves the same-account draft, automatically refreshes access and returns for review and another explicit action. Verification never replays a mutation. Multiple editors can work concurrently.

Building dimensions and floor selection, an SVG floor plan and icon tool selector, and an item list and properties forms share the current in-memory design. The plan is illustrative and does not change the live building. The simulator header shows a brief building status, with saved and running revisions, activation and cleanup counts in expandable details, including when the editor is closed.

## Editing tasks

| Task | Current interaction |
|---|---|
| Change floors and dimensions | Apply the building form; reducing floors requests confirmation with affected item counts. |
| Add a room | Use the room tool or the add-room form; stable IDs and a sensor at the room centre (snapped to the 0.5 m grid) are created. |
| Start a building | Choose **Start blank** for one empty floor or **Start with default building** for the original four floors. Confirm replacement; the saved building is unchanged until saved. |
| Add a door or light | Use the plan tool with a selected room, or add from the selected room's properties and adjust position. |
| Add a walkway or stairs | Use a plan tool, or add at the origin from the item panel and edit properties. Stairs start on the lower floor and connect to the next floor. |
| Select, move or resize | Drag an existing item in select or move mode, or select it and use its properties; the move tool also places a selected item. Drag a selected room's bottom-right handle to resize, or click, tap, or activate the handle with Enter or Space to focus its width in Properties. |
| Connect devices | Use sensor or light properties to connect to the floor controller or leave it disconnected. The plan displays logical connections, not physical cable routes. |
| Delete an item | Select a room, door, light, walkway or stairs and use **Delete selected item** beside the plan. Confirm removal; room removal includes its dependent devices. Sensors and controllers are required by the current model. |
| Inspect the plan | Zoom in or out, pan when zoomed and use **Fit all** to return to the whole plan. Room labels are clipped to their rooms; full names remain in the item list and selection. |
| Undo or redo | Use session history. Undoing a saved edit creates unsaved changes and requires another save; history does not survive editor exit or restart. |

The default four-floor building is 10 × 8 m; **Start blank** creates a 20 × 20 m building. Existing designs retain their saved dimensions. The plan and 3D view use the same geometry when they show the same design; local edits do not affect the running view until activated. The plan includes extra space around the footprint for exterior access. Grid, bounds, names, wiring and save validation are detailed in [building design and validation](../../../plans/building-editor-spec.md#building-design-and-validation). Invalid intermediate changes remain in the open editor until corrected or discarded. Existing generated access is represented as editable objects. The baseline seed approximates the original room layout; access objects do not guarantee routes from interior doors.

Starting over discards unapplied form values, but the design replacement can be undone. Replacement objects receive new IDs; saving replaces the previous devices and queues controller cleanup. Doors are rectangles aligned with room walls, and controllers are boxes. The selected item, **Clear selection** and delete actions appear above the plan, while **Items and connections** is right of the plan on desktop and below it on narrow screens. Choose **Select**, then **Clear selection** to remove a resize handle that overlaps another item, then select that item on the plan; the item list is also always available. Clearing selection confirms before discarding unapplied properties.

## Save and exit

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
flowchart TD
    Entry("Dashboard Edit design") --> Load("Read saved design without mutation")
    Load -->|success| Edit("Edit in browser memory")
    Load -->|failure| Retry("Show error and retry")
    Retry --> Load
    Edit -->|save| Validate("Validate design")
    Validate -->|invalid| Edit
    Validate -->|valid| Assurance("Check role and MFA proof")
    Assurance -->|valid proof| Saved("Persist saved design")
    Assurance -->|missing proof| Verify("Hosted Auth0 verification")
    Verify -->|same-account success| Review("Refresh access; preserve draft")
    Review -->|review and Save again| Validate
    Verify -->|cancel or failure| Edit
    Saved --> Activate("Attempt activation")
    Activate -->|success| Active("Running design updated")
    Activate -->|failure| Failed("Saved; activation failed")
    Failed -->|retry in editor or restart| Activate
    Edit -->|confirmed exit| Leave("Return to launch destination")
    Active -->|exit editor| Leave
    Leave -->|dashboard launch| Dashboard("Dashboard; building remains selected")
    Leave -->|direct editor URL| Viewer("Building Control")
    classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
```

Save reports validation or persistence errors and keeps the editor open. A successful save updates the persisted design but may still report failed activation; the UI identifies saved and running revisions in expandable details and offers activation retry. Restart restores the active design and retries a different saved revision. There is no periodic activation retry. Pending or failed cleanup is highlighted in the brief status; expandable details show pending, failed, completed or cancelled counts in the editor, and pending, failed and completed counts in the header. Failed cleanup is retried in the background when MQTT is connected, with an editor retry control.

**Exit editor** confirms before discarding unsaved changes, including unapplied form values. Dashboard **Edit design** links, including entry after creating a building, return to the dashboard with that building selected. A direct editor URL without the dashboard return marker still exits to Building Control. If a save's outcome is uncertain, the confirmation warns that it may have completed. Other actions that replace unapplied form changes request their own confirmation. Unsaved changes do not survive exit or reload. The editor keeps only the attempted revision in browser storage; opening a read-only snapshot does not fence it. Uncertain-save recovery remains a separate explicit, MFA-protected operation before another save; storage limitations are described in [failure and recovery](../../../technical/building-editor.md#failure-and-recovery).

## Feedback and accessibility

Activating **Edit design** moves focus to the editor heading. Dashboard-launched exits move focus to the dashboard route region; direct editor exits restore the live workspace and its building heading. The editor uses labelled controls, headings, an item list, forms and text status in addition to the visual plan. The selected item is highlighted in both the list and plan, and its name appears in the properties heading. It reports loading, persistence errors, conflicts and activation/cleanup state. If saving succeeds but refreshing the live simulator fails, the editor explicitly distinguishes the saved design from the stale live view. A revision conflict or uncertain save disables edits; local JSON export remains available, and the user can explicitly discard local changes and load the saved design. For an uncertain save this action first fences the outstanding save; a failure leaves the draft and uncertain state intact. If pending form values cannot form a valid design, export produces a clearly marked recovery JSON file containing the unchanged design and raw form values rather than a valid design export.

The editor panel is a React and strict TypeScript component using Material UI controls and the simulator's shared light workspace theme. The SVG plan and item-list/form paths are composed in `frontend/editor/BuildingEditor.tsx`; validation and session history remain in the existing browser helper modules. The complete app is bundled locally with Vite before publish.

The plan is not the only selection and placement path: item-list buttons and forms support non-pointer editing. Selection and validation feedback, focus management, live announcements, keyboard operation and the parity of all editing paths require continued verification. Follow the [shared design language](../../design-language.md) and [simulator design language](../main/design-language.md).

## Responsive behavior

The current editor uses a three-column layout at wider widths and stacks its regions at 900px and below. Actions wrap, inputs fit their containers, and the page does not impose a 320px minimum width that would overflow a narrower content viewport. The [UI wireframes](ui.md#layout-wireframes) remain illustrative targets, not proof of rendered behavior.

## Editing experience

The [historical desktop and mobile concepts](ui.md#historical-high-fidelity-designs) explored a compact icon toolbar and a larger plan workspace. The named icon toolbar and dragging existing items are implemented; creation tools retain click-to-place. Dragging new items from a palette is not in the agreed scope. Selection and precise positioning remain available through the item list and labelled forms without a pointer, as do undo, validation, conflict recovery and saving.

A drag shows a grid-snapped preview; Escape cancels it. Room fixtures move with their room, and a completed move or resize is one history entry. Resizing keeps the top-left fixed, clamps dimensions to at least 1 m and the building bounds, and leaves fixture positions unchanged. A resize that would strand a sensor or light outside the room or a door off its boundary is rejected with a message, matching the properties form. Pending form changes require confirmation before a move or resize replaces them. Other invalid drops, such as room overlaps, remain editable and report a validation issue before save.

## Remaining work

- Continue verifying desktop, narrow-mobile and keyboard workflows, zoom, focus, errors and confirmations.
- Production hosting and operations remain unimplemented; see [remaining gaps](../../../plans/building-editor-spec.md#remaining-gaps).

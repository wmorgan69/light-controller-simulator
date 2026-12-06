# Building dashboard UX concept

**The dashboard and workspace refresh are implemented; these static UX concepts are not screenshots or evidence of browser/UX validation.** Names, locations and invitation counts are fictional, not live data. The [multi-building dashboard specification](../../plans/multi-building-dashboard-spec.md#building-dashboard-and-map) records the dashboard behavior. The [shared workspace](../building-control/main/design-language.md#proposed-shared-workspace) aligns the surrounding controls with Instrumentation while retaining a dark 3D scene.

## Design references

The [map privacy choice concept](map-privacy-choice.html) is an interactive visual exploration of a one-time browser choice before imagery loads, not a complete interaction specification; follow the requirements below where its behavior differs. The flow is implemented; authenticated live-service behavior remains unverified. The existing [dashboard snapshot in the design evolution gallery](../design-evolution.md#a-shared-building-workspace) shows imagery already rendered but does not show the choice.

![Proposed desktop workspace with a header, invitation banner, map, searchable building list and direct actions for the selected building.](desktop.svg)

![Proposed mobile workspace with a searchable list, selected-building actions, explicit selection controls and collapsed map.](mobile.svg)

![Account menu concept: signed-in users can open Users & access or sign out; administration remains permission-gated.](account-menu.svg)

![High-fidelity mockup of a selected building card with a fault badge and an attention summary.](building-status-hidef.png)

This visual proposal explores placing a **FAULT** badge beside the building name and a short device-attention summary below the building details. The values are illustrative; the mockup does not define or claim live status aggregation.

The building list now uses the authenticated Instrumentation telemetry snapshot and transport status for each authorized building. Faulted and offline controllers receive visible summaries; controllers whose observations exceed Instrumentation's stale threshold are reported as offline. An empty snapshot waits for telemetry only when MQTT is connected, or when HTTP polling is available and this building's snapshot is current; a successful HTTP poll for a different building is not enough. Otherwise, status is unavailable and retries automatically. Access-denied responses are clearly marked without repeated polling. Healthy buildings show a compact **Operational** badge. Changes after the initial snapshot are announced politely to screen readers.

The map is schematic, not actual imagery. The mobile image shows the map collapsed, while the intended dashboard layout starts expanded after the user's first-use privacy choice. These illustrations do not show that choice. The light shell takes its cards, typography and spacing cues from the Instrumentation reference.

The dashboard header contains only the product name, Buildings and an account menu. The account menu opens **Users & access**, with global **Users** administration restricted to `accounts:admin`. Every building member can open **Building access** and leave their own membership; only authorized owners can manage other members and invitations. Global administrators do not automatically become building owners. **Sign out** remains separate. On mobile, the account control has a visible dropdown cue and the accessible name **Account menu**. The selected-building actions expose **Building Control**, **Instrumentation** and, when permitted, **Edit design** directly; **More** retains details and a shortcut to central membership management, where **Leave building** preserves its confirmation and recovery flows. Each unselected row has an obvious **Select** control; selecting it updates the selected building and map, even without coordinates. Adding a building opens a separate form. The [SPA shell](../../plans/microsite-spa-spec.md) loads the separately built sites within the same tab.

Invitation forms distinguish **Invite to building** from **Invite to application**. Building invitations specify a role, start account setup if needed, and grant membership only after acceptance. Application invitations in Users create accounts without granting building access. Each form explains its scope; authorization and invitation behavior are unchanged.

## Form design

The approved [MFA editing design](mfa-editing.md) and [interactive concept](mfa-editing.html) show populated editable details immediately. Save reuses valid MFA; only missing proof initiates hosted verification. A successful same-account refresh returns to the preserved draft for review and another explicit Save, never an automatic mutation. The concept is not a live authentication flow.

![Desktop add and edit forms with the building name above a grouped, side-by-side pair of coordinate fields.](forms-desktop.svg)

![Mobile add and edit forms with grouped, vertically stacked coordinate fields.](forms-mobile.svg)

These are separate states, not forms displayed together in the application. Align labels, input edges and actions; group latitude and longitude under **Optional location** with the instruction to enter both or neither. Place actions after the fields. On narrow screens the coordinates stack within the same group; labels, errors and actions remain visible and keyboard accessible.

When the map is ready, **Edit building details** also offers a pin-icon **Choose on map** action. It enters an explicit picking mode with a map instruction, **Enter coordinates manually** action and **Cancel** control. Selecting a point fills both coordinate fields, previews the draft location and returns focus to latitude without saving. The manual-entry action exits picking mode and focuses latitude; **Cancel** returns focus to **Choose on map**. On narrow screens the map expands and scrolls into view. Map picking is unavailable when map imagery cannot be used. Saving or closing the details panel exits picking mode.

### Form and recovery flow

![Flow wireframe comparing building creation and details editing, including validation, uncertain creation and fenced update recovery.](forms-flow.svg)

Enter a name and either both coordinates within bounds or neither; correct validation errors before submitting. Creating requires `buildings:create`. **Create building and open editor** creates a blank 20 × 20 m building with one floor and a controller and opens its editor. The dashboard launch includes `returnTo=dashboard`; **Exit editor** returns to the dashboard with that building selected after any required unsaved-change confirmation. If another draft or pending operation blocks navigation, the dashboard confirms the creation and offers an **Edit design** link after that work is resolved. If creation is uncertain, refresh and check the list; an absent entry does not prove the original request cannot still complete, because this check does not fence it. A safe retry cannot be guaranteed. Opening and changing details requires editor or owner access, not an MFA challenge; saving still requires valid MFA. On conflict or an uncertain update, block saving until an authorized user explicitly checks current details. This check fences the pending revision, replaces the draft with returned values for review, and requires a separate save; a failed check leaves saving blocked. Hosted verification automatically refreshes same-account access but never retries a mutation. Cancel leaves without saving. The [interactive creation concept](add-building-flow.html) illustrates the intended path; it does not create or save data.

```mermaid
flowchart TD
    Add("Add building") --> Form("Enter name and optional location")
    Form --> Create("Create blank building")
    Create -->|confirmed| Guard("Check navigation guards")
    Guard -->|allowed| Editor("Open building editor")
    Guard -->|blocked or declined| Link("Keep other work and offer editor link")
    Create -->|uncertain| Check("Refresh and check the building list")
    classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
```

The text above provides a readable equivalent on narrow screens; the [full-size flow](forms-flow.svg) can also be opened separately.

### Dashboard redesign exploration

These desktop concepts are unimplemented proposals with fictional data. The intended first-use privacy choice, attribution and list-only behavior apply, but are not shown in these images. The navigation treatment is a visual proposal; the SPA architecture is described separately. The selected Workspace A direction is detailed in the desktop and mobile references above; other interaction states need further design.

- [A: Workspace](concepts/workspace.svg) balances a left-hand map and right-hand list with a simplified dashboard header.
- [B: Map explorer](concepts/map-explorer.svg) gives the map more space and uses a compact list and selected-building action bar.
- [C: Systems console](concepts/systems-console.svg) uses a persistent navigation rail and building switcher.
- [D: Workspace with systems navigation](concepts/workspace-console.svg) combines A's map/list layout with C's building switcher in a shared top bar.

For the switcher explored in concepts B, C and D, list, map and navigation share one selected building. If search clears the selection, the switcher shows **No building selected** and building-specific navigation is unavailable until another selection is made. Choosing a building excluded by the current search clears the search so that building is visible in the list and, when available and located, on the map. The **More** menu groups role-permitted details, design and member management actions, plus **Leave building** for members of every role.

## Tasks and navigation

```mermaid
flowchart LR
  FirstVisit("First visit") --> Choice{"Map privacy choice"}
  Choice -->|Load map| StoreMap["Remember map choice"]
  Choice -->|Use list only| StoreList["Remember list-only choice"]
  StoreMap --> DashboardMap["Dashboard with map"]
  StoreList --> DashboardList["Dashboard without imagery"]
  SavedMap("Saved map choice") --> DashboardMap
  SavedList("Saved list-only choice") --> DashboardList
  DashboardMap -->|Map privacy: Use list only| Warn["Stop map; warn queued tile requests may still start or finish"]
  Warn --> StoreList
  DashboardList -->|Map privacy: Load map| StoreMap
  DashboardMap -->|tile failure| Error("Explain failure; list remains usable")
  Error -->|retry| DashboardMap
  DashboardMap -->|building marker| Instrumentation("Guarded navigation to Lighting Instrumentation")
  DashboardList -->|select| Selection("Expose building site links")
  classDef panel fill:#1E293B,stroke:#60A5FA,color:#F8FAFC
  class FirstVisit,Choice,StoreMap,StoreList,SavedMap,SavedList,DashboardMap,DashboardList,Warn,Error,Instrumentation,Selection panel
  linkStyle default stroke:#60A5FA
```

1. After sign-in, load the user's authorized buildings and pending invitations. Selecting a list entry centers its marker. Clicking a building marker opens Lighting Instrumentation directly for that building.
2. Open **Building Control** or **Instrumentation** for the selected building. The destinations receive the building ID; the server checks access independently.
3. If permitted, choose **Add building**, **Edit design** to enter the floor-plan editor directly, or **Edit details** to change the name or optional location immediately. Neither edit action requests MFA just to show the local draft. Saving remains server-authorized. The normal **Building Control** destination is the live viewer, without a second **Edit design** action or a proactive MFA notice.
4. Open **Users & access** from the account menu, or use **More → Manage access** as an owner or **More → Building access** as another member to reach it with the building selected. Owners manage members, invitations and roles there; every member retains the self-leave action. These forms do not appear below building details. Opening the details form or **More** alone must not load a nested **Building access** panel or initiate its verification.
5. Review the invitation banner below the dashboard introduction and above the map/list workspace; accept or decline using the verified-email flow in the specification. Empty and unavailable invitation states stay in that position.

The implemented dashboard replaced the initial shell's general site cards with the authorized building list and map. Membership and invitation controls are also implemented. The drawings remain conceptual and do not establish that the current desktop or narrow-mobile experience has been browser/UX validated.

## Layout and interaction

- Above `760px`, use a flexible map on the left and a searchable building list on the right; keep the selected building's actions with its list item. The illustrated desktop is `1440 × 900` CSS pixels.
- On a browser's first visit, show the privacy choice before the dashboard. After the user chooses, show the dashboard in the saved mode; at or below `760px`, place its list before the initially expanded map in the normal page flow. The map can be hidden and shown again. Keep **Map privacy** beside provider attribution when imagery is visible and available in list-only and map-error states; when the map is collapsed, hide attribution but retain **Map privacy**. The illustrated mobile viewport is `390px` wide; the image shows a scrollable page, not a fixed-height screen.
- Search filters building names or IDs locally from the authorized list and hides the corresponding non-matching markers. List selection centers the matching marker; marker activation opens Lighting Instrumentation with the same building UUID. Filtering does not change authorization. A keyboard-operable selection control exists for every unselected row, including buildings without a location; its accessible name includes the building name, for example **Select West Annex**. The selected state is conveyed in text as well as color, and actions are separate controls rather than nested interactive elements. If a selected building no longer matches, clear the selection and its actions; clearing the search restores entries without selecting a building. Building names wrap and actions stack where needed.
- Before the first dashboard view, explain that loading third-party map tiles sends the user's IP address and request metadata to the tile provider. Present **Load map** and **Use list only** buttons with icons and visible text labels. No map imagery or tile requests may start before the user chooses. Remember the choice per browser for later visits: **Load map** permits imagery; **Use list only** keeps imagery disabled.
- Provide **Map privacy** on the dashboard so the user can review the choice and change it later. When changing from map to list-only, warn that tile requests already queued may still start or finish even though further map loading is stopped. This warning is relevant only after imagery has been enabled; choosing list-only before any map request means no tile requests have been made. A map is not needed to use building actions. Identify the configured provider and link to its privacy policy or website. Explain browser-storage failures and that an unsaved choice applies only for the current visit; a different provider origin requires a new map choice.
- Related actions use wrapping flex groups with consistent gaps and vertically aligned controls, including mixed icon links and plain buttons. Check verification recovery actions as well as **Save details** / **Cancel**; verification must not introduce a second misaligned action row.
- Center the initial selected building at street/neighborhood scale (450-metre Cesium 2D camera height), and recenter when the selected building or its coordinates change. A lone located building uses the same close framing even without a selection; multiple locations are fitted together. Same-location refreshes retain manual zoom. An initial selection without coordinates fits the available located buildings; switching to an unlocated building does not move the camera.
- Refine map tiles more closely than Cesium's default so street-level details are sharper; this can require more tile requests and rendering work, and detail remains limited by the configured provider.
- While the initial map or a replacement layer loads, retain the viewport and show loading feedback until a frame at the intended camera position has rendered with its current tiles loaded. Tile or rendering errors retain the retry and list alternatives.
- When a public MapTiler key is configured, offer a compact **Layers** button with illustrative Road, Satellite and Hybrid thumbnail radio controls. Road is the initial default. Clicking a style closes the panel and returns focus to Layers; arrow keys switch styles while keeping the panel open, and Escape closes it. Switching preserves zoom, position, selected building and location picking. Keep Layers usable after imagery failure so another style can be chosen, and retain retry and list navigation. Road and Hybrid labels are part of the imagery; there is no independent labels checkbox or 3D mode.
- Use high-DPI MapTiler Road and Hybrid tiles and device-resolution rendering. Give all building markers a white contrast halo for aerial backgrounds, retaining the stronger selected outline. Show the MapTiler logo and linked credits with imagery, and OpenStreetMap contributors for Road and Hybrid. Thumbnail previews are CSS illustrations, not tile requests.
- Show only one **Map privacy** trigger: at the map footer, including collapsed/mobile and map-error states, or as a fallback below the content if no map workspace exists. Remove the duplicate above invitations. In MapTiler mode, the first-use and later privacy disclosures name MapTiler and `api.maptiler.com`, explain Road/Satellite/Hybrid and logo requests plus the public key, and link directly to its privacy policy. No provider logo loads before consent or in list-only mode.
- Keep loading, error/retry and list-only feedback visible even when the mobile map is collapsed; only the map content, style picker and attribution collapse. Privacy triggers expose the panel's expanded state and relationship. Style switching while choosing coordinates retains that mode without scrolling or moving focus back to its instruction.
- Use a bold building name aligned with the selected card's metadata and actions. Show a compact **Selected** badge beside the name instead of repeating it below the floor count; retain the building-specific accessible selection state.
- Represent each location with an illustrative building symbol whose visible storeys match the active design's 1–10 floors, with the same count in the list. Render the symbol at higher image resolution without enlarging its map footprint, and outline the selected marker in blue and white. Hovering over a marker shows its building name; the list provides the same names without hover. This is not a surveyed footprint or physical-height model. If the count is missing, show **Floor count unavailable** and a question-mark symbol rather than assuming a floor count. Marker clicks respect the shell's unsaved/pending-work navigation guard; the list's Instrumentation link remains the non-map equivalent.
- A building without coordinates stays in the list and says **Location not set**; it has no marker. Enter both latitude and longitude, or neither. No device location is requested.
- Only callers with `buildings:create` see **Add building**. Editors and owners can edit details or open the design editor without MFA merely to work locally; saving and other protected mutations retain MFA enforcement. Viewers and operators still have both site links, but not edit actions. Server authorization remains authoritative.
- Building Control, Lighting Instrumentation, Edit design and Save details retain visible labels alongside decorative icons. The More chevron follows its expanded state; these icons do not change accessible names. The approved verification flow uses an Auth0-hosted popup and automatically rechecks the original page's account and access on success. The original same-account draft still requires review and an explicit save.
- Opening the details form moves focus to the name field; cancelling or completing the form returns focus to its visible **More** trigger. If the trigger is unavailable, such as when a renamed building no longer matches the search, focus moves to search and the cleared selection is announced; if search is unavailable, focus moves to the list status.
- Account and **More** menus open by keyboard or pointer, support keyboard navigation, and close on Escape with focus returned to their trigger. The account trigger exposes its expanded state and accessible name.
- The list is the equivalent non-map path: use semantic headings, named buttons and links, visible focus, and at least `44 × 44` CSS-pixel target sizes. Marker selection must not be the only way to reach any action. Respect reduced motion and do not move focus unexpectedly when the map changes.

## States and feedback

| State | Proposed behavior |
|---|---|
| First visit | Show the privacy explanation and **Load map** / **Use list only** choices before the dashboard; never request imagery before a choice. |
| Saved map choice | Show the dashboard with imagery enabled; keep **Map privacy** available to switch to list-only. |
| Saved list-only choice | Show the dashboard and searchable list without requesting imagery; keep **Map privacy** available to enable the map. |
| Loading | Show a labeled loading state; do not imply that there are no buildings. |
| No buildings | Explain that no buildings are available; show **Add building** only if permitted and retain pending invitations. |
| No search matches | Say no buildings match, with a way to clear the search. |
| No location | Show the building in the list with **Location not set**, without a marker. |
| Map unavailable | Explain that the map could not load and offer retry; the list, selection and navigation stay usable. |
| Building list unavailable | Explain the failure and offer retry; do not treat cached buildings as current permissions. |
| Permission changed | Refresh access and explain that an action is no longer available. A forbidden or missing building must not be presented as an accessible one. |
| MFA required | Follow the [approved verification flow](mfa-editing.md): edit immediately and reuse valid proof when saving. Only a protected save or deliberately invoked access-management operation initiates hosted verification when proof is missing. Keep one progress/recovery state and preserve the same-account draft on the original page, but not across reloads. Successful same-account verification automatically rechecks access; review and explicitly Save again. Verification never saves or replays an action. Failed checks, closed/blocked windows and cancellation offer recovery; changed access is reported. The API independently requires `amr: mfa` or exactly one authenticated-MFA claim equal to `true`, not `mfa_required` alone. |
| Details conflict | Keep the draft and block saving until the user checks current details. Checking replaces the draft for review before another explicit save. |
| Details save uncertain | Block another save until an editor or owner checks current details. Pending attempts remain visible across reloads and tabs of the same browser while site data is retained; the draft itself is not persisted. Checking prevents the original attempt from taking effect later and replaces any open draft for review. If browser storage or secure-context cryptography is unavailable, explain that saving cannot proceed. |
| Invitations | Show pending invitations separately from memberships. Acceptance and decline report their result and refresh the list. |
| Invitations unavailable | Explain that invitations could not be loaded and offer retry; do not imply there are none. Building navigation remains available. |
| Owner invitation update uncertain | Allow navigation while retaining a building-scoped recovery marker without the invitation draft, while browser site data is retained. An authorized owner on the same browser must choose **Check invitation update** and review the current list before another invitation change; the original action is not replayed. A returning non-owner sees that an owner on this browser must check it. Explain storage or recovery failures and keep further changes disabled. Definitive owner-access loss discards owner drafts; MFA rechecks retain them. |
| Membership update uncertain | Allow navigation while retaining a building-scoped marker in browser site data. Block further membership changes in that browser until an authorized owner chooses **Check membership update** and reviews the member list; do not replay the original action. If access is lost, the marker remains available for another owner on the same browser. A user can also check their own pending leave from the dashboard or Users & access after the building disappears. Explain storage or recovery failures without treating a list refresh as confirmation. |

CesiumJS uses the tile source and attribution supplied by map configuration. Earlier production bundles were browser-checked at `1440px` and `320px`, including real public OpenStreetMap imagery, four-floor marker navigation, owner/admin separation, self-leave and recovery. Workspace alignment, full-width lower panels and keyboard table scrolling were also checked at `760px` and `762px`. Those checks predate the first-use privacy flow. Account/API, telemetry and hosted-verification behavior used synthetic fixtures; these checks do not establish live Auth0, real telemetry or authenticated deployed-flow coverage. Live MFA was confirmed separately by the application operator. See the [map requirements](../../plans/multi-building-dashboard-spec.md#building-dashboard-and-map) for location handling and failure behavior.

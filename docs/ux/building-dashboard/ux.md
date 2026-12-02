# Building dashboard UX concept

**The dashboard and workspace refresh are implemented; these static UX concepts are not screenshots or evidence of browser/UX validation.** Names, locations and invitation counts are fictional, not live data. The [multi-building dashboard specification](../../plans/multi-building-dashboard-spec.md#building-dashboard-and-map) records the dashboard behavior. The [shared workspace](../building-control/main/design-language.md#proposed-shared-workspace) aligns the surrounding controls with Instrumentation while retaining a dark 3D scene.

## Design references

![Proposed desktop workspace with a header, invitation banner, map, searchable building list and direct actions for the selected building.](desktop.svg)

![Proposed mobile workspace with a searchable list, selected-building actions, explicit selection controls and collapsed map.](mobile.svg)

![Account menu concept: signed-in users can open People and access or sign out; administration remains permission-gated.](account-menu.svg)

The map is schematic, not actual imagery. Imagery now loads automatically with a visible privacy notice and provider attribution. The mobile image shows the map collapsed, although it now starts expanded. The light shell takes its cards, typography and spacing cues from the Instrumentation reference.

The dashboard header contains only the product name, Buildings and an account menu. The account menu opens **People and access**, with global **Users** administration restricted to `accounts:admin`. Every building member can open **Building access** and leave their own membership; only authorized owners can manage other members and invitations. Global administrators do not automatically become building owners. **Sign out** remains separate. On mobile, the account control has a visible dropdown cue and the accessible name **Account menu**. The selected-building actions expose **Building Control**, **Instrumentation** and, when permitted, **Edit design** directly; **More** retains details and a shortcut to central membership management, where **Leave building** preserves its confirmation and recovery flows. Each unselected row has an obvious **Select** control; selecting it updates the selected building and map, even without coordinates. Adding a building opens a separate form. The [SPA shell](../../plans/microsite-spa-spec.md) loads the separately built sites within the same tab.

Invitation forms distinguish **Invite to building** from **Invite to application**. Building invitations specify a role, start account setup if needed, and grant membership only after acceptance. Application invitations in Users create accounts without granting building access. Each form explains its scope; authorization and invitation behavior are unchanged.

## Form design

The approved [MFA editing design](mfa-editing.md) and [interactive concept](mfa-editing.html) show populated editable details immediately. Save reuses valid MFA; only missing proof initiates hosted verification. A successful same-account refresh returns to the preserved draft for review and another explicit Save, never an automatic mutation. The concept is not a live authentication flow.

![Desktop add and edit forms with the building name above a grouped, side-by-side pair of coordinate fields.](forms-desktop.svg)

![Mobile add and edit forms with grouped, vertically stacked coordinate fields.](forms-mobile.svg)

These are separate states, not forms displayed together in the application. Align labels, input edges and actions; group latitude and longitude under **Optional location** with the instruction to enter both or neither. Place actions after the fields. On narrow screens the coordinates stack within the same group; labels, errors and actions remain visible and keyboard accessible.

### Form and recovery flow

![Flow wireframe comparing building creation and details editing, including validation, uncertain creation and fenced update recovery.](forms-flow.svg)

Enter a name and either both coordinates within bounds or neither; correct validation errors before submitting. Creating requires `buildings:create`. If creation is uncertain, refresh and check the list; an absent entry does not prove the original request cannot still complete, because this check does not fence it. A safe retry cannot be guaranteed. Opening and changing details requires editor or owner access, not an MFA challenge; saving still requires valid MFA. On conflict or an uncertain update, block saving until an authorized user explicitly checks current details. This check fences the pending revision, replaces the draft with returned values for review, and requires a separate save; a failed check leaves saving blocked. Hosted verification automatically refreshes same-account access but never retries a mutation. Cancel leaves without saving. These flows are design references, not proof of implementation validation.

The text above provides a readable equivalent on narrow screens; the [full-size flow](forms-flow.svg) can also be opened separately.

### Dashboard redesign exploration

These desktop concepts are unimplemented proposals with fictional data. Imagery now loads automatically; the privacy notice, attribution and list-only requirements apply. The navigation treatment is a visual proposal; the SPA architecture is described separately. The selected Workspace A direction is detailed in the desktop and mobile references above; other interaction states need further design.

- [A: Workspace](concepts/workspace.svg) balances a left-hand map and right-hand list with a simplified dashboard header.
- [B: Map explorer](concepts/map-explorer.svg) gives the map more space and uses a compact list and selected-building action bar.
- [C: Systems console](concepts/systems-console.svg) uses a persistent navigation rail and building switcher.
- [D: Workspace with systems navigation](concepts/workspace-console.svg) combines A's map/list layout with C's building switcher in a shared top bar.

For the switcher explored in concepts B, C and D, list, map and navigation share one selected building. If search clears the selection, the switcher shows **No building selected** and building-specific navigation is unavailable until another selection is made. Choosing a building excluded by the current search clears the search so that building is visible in the list and, when available and located, on the map. The **More** menu groups role-permitted details, design and member management actions, plus **Leave building** for members of every role.

## Tasks and navigation

```mermaid
flowchart LR
  Settings("Map settings") -->|available| Map("Automatic map and privacy notice")
  Settings -->|unavailable| Retry("Retry settings; list remains usable")
  Map -->|list only| List("Searchable list")
  List -->|reload imagery| Map
  Map -->|failure| Error("Retry map; list remains usable")
  Error -->|retry| Map
  Map -->|building marker| Instrumentation("Guarded navigation to Lighting Instrumentation")
  List -->|select| Selection("Center building; expose site links")
  classDef panel fill:#1E293B,stroke:#60A5FA,color:#F8FAFC
  class Settings,Map,Retry,List,Error,Instrumentation,Selection panel
  linkStyle default stroke:#60A5FA
```

1. After sign-in, load the user's authorized buildings and pending invitations. Selecting a list entry centers its marker. Clicking a building marker opens Lighting Instrumentation directly for that building.
2. Open **Building Control** or **Instrumentation** for the selected building. The destinations receive the building ID; the server checks access independently.
3. If permitted, choose **Add building**, **Edit design** to enter the floor-plan editor directly, or **Edit details** to change the name or optional location immediately. Neither edit action requests MFA just to show the local draft. Saving remains server-authorized. The normal **Building Control** destination is the live viewer, without a second **Edit design** action or a proactive MFA notice.
4. Open **People and access** from the account menu, or use **More → Manage access** as an owner or **More → Building access** as another member to reach it with the building selected. Owners manage members, invitations and roles there; every member retains the self-leave action. These forms do not appear below building details. Opening the details form or **More** alone must not load a nested **Building access** panel or initiate its verification.
5. Review the invitation banner below the dashboard introduction and above the map/list workspace; accept or decline using the verified-email flow in the specification. Empty and unavailable invitation states stay in that position.

The implemented dashboard replaced the initial shell's general site cards with the authorized building list and map. Membership and invitation controls are also implemented. The drawings remain conceptual and do not establish that the current desktop or narrow-mobile experience has been browser/UX validated.

## Layout and interaction

- Above `760px`, use a flexible map on the left and a searchable building list on the right; keep the selected building's actions with its list item. The illustrated desktop is `1440 × 900` CSS pixels.
- At or below `760px`, present the privacy notice before the list, followed by the initially expanded map in the normal page flow; the map can be hidden and shown again. Place link-styled map privacy and list-only/reload buttons beside the provider attribution in the map footer. With map configuration loaded, keep the controls available when the map is collapsed, but hide attribution while it is not visible. The illustrated mobile viewport is `390px` wide; the image shows a scrollable page, not a fixed-height screen.
- Search filters building names or IDs locally from the authorized list and hides the corresponding non-matching markers. List selection centers the matching marker; marker activation opens Lighting Instrumentation with the same building UUID. Filtering does not change authorization. A keyboard-operable selection control exists for every unselected row, including buildings without a location; its accessible name includes the building name, for example **Select West Annex**. The selected state is conveyed in text as well as color, and actions are separate controls rather than nested interactive elements. If a selected building no longer matches, clear the selection and its actions; clearing the search restores entries without selecting a building. Building names wrap and actions stack where needed.
- Load third-party imagery automatically and visibly explain that the provider receives the user's IP address and approximate viewed area. The expanded notice warns that queued requests may still start or finish after switching to list-only; that warning is also shown in list-only mode even if the explanation was dismissed. Expandable privacy details explain that browser information, referrer and access time may also be received, while building names, IDs and exact marker coordinates are not sent. Put link-styled **Map privacy** and list-only/reload buttons beside the configured provider-attribution link in the map footer. Show the attribution once while imagery is visible; hide it in list-only, map-error and mobile-collapsed states. A map is not needed to use building actions.
- **Dismiss** remembers the notice preference in this browser's localStorage; **Map privacy** reopens it. Dismissal removes the large card and explanatory copy, including the queued-request warning while imagery is active. Keep map privacy and list-only/reload controls available in the map footer. Switching to list-only shows the queued-request warning again so dismissal never implies cancellation of requests already queued. If browser storage cannot be read or changed, keep the notice visible and explain that the preference could not be remembered.
- Related actions use wrapping flex groups with consistent gaps and vertically aligned controls, including mixed icon links and plain buttons. Check verification recovery actions as well as **Save details** / **Cancel**; verification must not introduce a second misaligned action row.
- Center the initial selected building at street/neighborhood scale (450-metre Cesium 2D camera height), and recenter when the selected building or its coordinates change. A lone located building uses the same close framing even without a selection; multiple locations are fitted together. Same-location refreshes retain manual zoom. An initial selection without coordinates fits the available located buildings; switching to an unlocated building does not move the camera.
- Refine map tiles more closely than Cesium's default so street-level details are sharper; this can require more tile requests and rendering work, and detail remains limited by the configured provider.
- Use a bold building name aligned with the selected card's metadata and actions. Show a compact **Selected** badge beside the name instead of repeating it below the floor count; retain the building-specific accessible selection state.
- Represent each location with an illustrative building symbol whose visible storeys match the active design's 1–10 floors, with the same count in the list. This is not a surveyed footprint or physical-height model. If the count is missing, show **Floor count unavailable** and a question-mark symbol rather than assuming a floor count. Marker clicks respect the shell's unsaved/pending-work navigation guard; the list's Instrumentation link remains the non-map equivalent.
- A building without coordinates stays in the list and says **Location not set**; it has no marker. Enter both latitude and longitude, or neither. No device location is requested.
- Only callers with `buildings:create` see **Add building**. Editors and owners can edit details or open the design editor without MFA merely to work locally; saving and other protected mutations retain MFA enforcement. Viewers and operators still have both site links, but not edit actions. Server authorization remains authoritative.
- Building Control, Lighting Instrumentation, Edit design and Save details retain visible labels alongside decorative icons. The More chevron follows its expanded state; these icons do not change accessible names. The approved verification flow uses an Auth0-hosted popup and automatically rechecks the original page's account and access on success. The original same-account draft still requires review and an explicit save.
- Opening the details form moves focus to the name field; cancelling or completing the form returns focus to its visible **More** trigger. If the trigger is unavailable, such as when a renamed building no longer matches the search, focus moves to search and the cleared selection is announced; if search is unavailable, focus moves to the list status. Choosing list-only confirms the mode and keeps focus on the nearby map reload control.
- Account and **More** menus open by keyboard or pointer, support keyboard navigation, and close on Escape with focus returned to their trigger. The account trigger exposes its expanded state and accessible name.
- The list is the equivalent non-map path: use semantic headings, named buttons and links, visible focus, and at least `44 × 44` CSS-pixel target sizes. Marker selection must not be the only way to reach any action. Respect reduced motion and do not move focus unexpectedly when the map changes.

## States and feedback

| State | Proposed behavior |
|---|---|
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
| Membership update uncertain | Allow navigation while retaining a building-scoped marker in browser site data. Block further membership changes in that browser until an authorized owner chooses **Check membership update** and reviews the member list; do not replay the original action. If access is lost, the marker remains available for another owner on the same browser. A user can also check their own pending leave from the dashboard or People and access after the building disappears. Explain storage or recovery failures without treating a list refresh as confirmation. |

CesiumJS is used for the map with provider details and linked attribution supplied by map configuration. OpenStreetMap is the configured provider only when its tile hostname is `tile.openstreetmap.org`; other providers display their configured website and a reminder to review their data policy. Current production bundles have been browser-checked at `1440px` and `320px`, including real public OpenStreetMap imagery, four-floor marker navigation, owner/admin separation, self-leave and recovery. Workspace alignment, full-width lower panels and keyboard table scrolling were also checked at `760px` and `762px`. Account/API, telemetry and hosted-verification behavior used synthetic fixtures; these checks do not establish live Auth0, real telemetry or authenticated deployed-flow coverage. Live MFA was confirmed separately by the application operator. See the [map requirements](../../plans/multi-building-dashboard-spec.md#building-dashboard-and-map) for location handling and failure behavior.

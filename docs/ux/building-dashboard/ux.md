# Building dashboard UX concept

**The dashboard is implemented; these are static UX concepts, not screenshots or evidence of browser/UX validation.** Names, locations and invitation counts are fictional, not live data. The [multi-building dashboard specification](../../plans/multi-building-dashboard-spec.md#building-dashboard-and-map) records current behavior and validation still pending. The existing [Building Control](../building-control/main/design-language.md) and [Instrumentation](../instrumentation/design-language.md) views retain their respective dark and light themes.

## Design references

![Desktop concept: map on the left and a building list with actions on the right.](desktop.svg)

![Mobile concept: building list first, map toggle and stacked building actions.](mobile.svg)

The map is schematic, not actual imagery. The desktop image illustrates the state after the user has chosen to load third-party imagery; it does not depict the preceding privacy notice or the linked provider attribution. The light shell takes its cards, typography and spacing cues from the Instrumentation reference; Building Control continues to use its dark, scene-focused presentation.

## Tasks and navigation

1. After sign-in, load the user's authorized buildings and pending invitations. Select a building from the list or its map marker; both selections stay in sync.
2. Open **Building Control** or **Instrumentation** for the selected building. The destinations receive the building ID; the server checks access independently.
3. If permitted, choose **Add building**, **Edit design** for the existing building editor, or **Edit details** to change the name or optional location. Design editing and details editing are separate actions. After choosing **Edit design**, select **Open building editor** in Building Control when access is confirmed.
4. Open invitations from the dashboard and accept or decline using the verified-email flow in the specification.

The implemented dashboard replaced the initial shell's general site cards with the authorized building list and map. Membership and invitation controls are also implemented. The drawings remain conceptual and do not establish that the current desktop or narrow-mobile experience has been browser/UX validated.

## Layout and interaction

- Above `760px`, use a flexible map on the left and a searchable building list on the right; keep the selected building's actions with its list item. The illustrated desktop is `1440 × 900` CSS pixels.
- At or below `760px`, present the list first and a **Show map** control; the map expands in the normal page flow and can be hidden again. The expanded map shows the same visible, linked provider attribution as the desktop map. The illustrated mobile viewport is `390px` wide; the image shows a scrollable page, not a fixed-height screen.
- Search filters building names locally from the authorized list and hides the corresponding non-matching markers. List selection and marker selection are synchronized; filtering does not change authorization. If a selected building no longer matches, clear the selection and its actions; clearing the search restores entries without selecting a building. Building names wrap and actions stack where needed.
- Before loading third-party imagery, explain that the provider may receive the user's IP address, approximate viewed area, browser information, referrer and access time; building names, IDs and exact marker coordinates are not sent. Offer an explicit choice to load the map or continue with the list only. Linked provider attribution is visible when map configuration is available. A map is not needed to use building actions.
- A building without coordinates stays in the list and says **Location not set**; it has no marker. Enter both latitude and longitude, or neither. No device location is requested.
- Only callers with `buildings:create` see **Add building**. Editors and owners can edit details or open the design editor, subject to MFA step-up. Viewers and operators still have both site links, but not edit actions. Server authorization remains authoritative.
- When opening or cancelling the details form, focus moves to the name field or back to **Edit details**. Choosing list-only returns focus to the visible map control.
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
| MFA required | Prompt the user to verify, then return to the local page; the user explicitly retries the action. |
| Details conflict | Keep the draft and block saving until the user checks current details. Checking replaces the draft for review before another explicit save. |
| Details save uncertain | Block another save until an editor or owner checks current details. Pending attempts remain visible across reloads and tabs of the same browser while site data is retained; the draft itself is not persisted. Checking prevents the original attempt from taking effect later and replaces any open draft for review. If browser storage or secure-context cryptography is unavailable, explain that saving cannot proceed. |
| Invitations | Show pending invitations separately from memberships. Acceptance and decline report their result and refresh the list. |
| Invitations unavailable | Explain that invitations could not be loaded and offer retry; do not imply there are none. Building navigation remains available. |

CesiumJS is used for the map with provider details and linked attribution supplied by map configuration. OpenStreetMap is the configured provider only when its tile hostname is `tile.openstreetmap.org`; other providers display their configured website and a reminder to review their data policy. Browser/UX and real provider/network validation are still pending. See the [map requirements](../../plans/multi-building-dashboard-spec.md#building-dashboard-and-map) for location handling and failure behavior.

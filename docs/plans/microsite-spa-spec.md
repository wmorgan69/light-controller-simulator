# SPA shell and microsite integration

**Status: implemented; validation pending.** The gateway serves separately built React frontends together. The shell loads Building Control and Instrumentation as modules, retaining their frontend and API boundaries while making ordinary in-app navigation behave as a single-page application (SPA).

## Table of contents

- [Goals and boundaries](#goals-and-boundaries)
- [Architecture](#architecture)
- [Implementation notes](#implementation-notes)
- [Navigation and selected building](#navigation-and-selected-building)
- [Proposed workspace UX refresh](#proposed-workspace-ux-refresh)
  - [Action iconography](#action-iconography)
  - [Editing eligibility and verification](#editing-eligibility-and-verification)
- [Authentication and authorization](#authentication-and-authorization)
- [Microsite integration contract](#microsite-integration-contract)
- [Unsaved work and recovery](#unsaved-work-and-recovery)
- [Delivery and rollout](#delivery-and-rollout)
- [Acceptance and validation](#acceptance-and-validation)
- [Remaining decisions](#remaining-decisions)

## Goals and boundaries

- Keep the dashboard shell, Building Control and Instrumentation as distinct frontend ownership and build boundaries. Keep Accounts, Building Control and Instrumentation APIs and their existing authorization boundaries separate.
- Provide one persistent shell and same-tab, no-full-page-reload navigation between the dashboard and the two building sites after the SPA has loaded. Preserve normal user-initiated open-in-new-tab behavior.
- Keep the selected building consistent across the shell and active site. Use the [dashboard design direction](../ux/building-dashboard/ux.md) for the dashboard; the detailed navigation within the building sites remains to be designed.
- Preserve existing public URLs and API contracts unless a separately reviewed change is necessary. A bookmarked URL, direct visit or browser refresh may load the document normally; subsequent in-app navigation must not require a full-page load.
- This is browser composition, not a merger of API services. Separately built frontends do not imply independently deployed sites: the gateway image packages the assets together.

## Architecture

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
flowchart LR
  Browser("Browser · one origin") --> Shell("SPA shell<br/>navigation + session state")
  Shell --> Dashboard("Building dashboard")
  Shell --> ControlSite("Building Control<br/>frontend module")
  Shell --> InstrumentationSite("Instrumentation<br/>frontend module")
  Shell --> Gateway("Gateway / BFF")
  ControlSite --> Gateway
  InstrumentationSite --> Gateway
  Gateway --> Accounts("Accounts API")
  Gateway --> Control("Building Control API")
  Gateway --> Instrumentation("Instrumentation API")
  classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
```

The shell owns the shared account boundary and navigation. It loads a separately built site module when its route is needed and presents loading and failure states without removing access to the rest of the shell. A site owns its feature UI and API interactions.

Do not use iframes as the composition mechanism. Current ingress headers prohibit framing, and embedding would complicate focus, routing and state coordination.

## Implementation notes

- Vite builds the shell and both sites separately; the gateway deploys them together. The shell loads `/building-control/dist/microsite.js` or `/instrumentation/dist/microsite.js` on demand. Version 1 of the module contract provides mount, readiness, failure, update and unmount operations. Modules have their own React runtime and scoped styles; they are trusted same-origin code, not isolated sandboxes.
- The gateway serves the shell for supported page routes and returns the shell's not-found view with HTTP 404 for unknown page routes. API, authentication and asset paths retain their own responses. Normal site links use same-tab history navigation; modified clicks retain browser behavior.
- `GET /auth/session-context` returns the authenticated account ID and opaque expected-session value with `Cache-Control: no-store`. The SPA checks `/api/accounts/me` and sends `X-Expected-Session` on protected API requests and logout. The gateway rejects a supplied mismatched value with HTTP 409 and `session_context_mismatch` before proxying or signing out. Headerless legacy clients remain accepted for compatibility and do not receive this binding protection. Existing CSRF and API authorization checks still apply.
- Dirty work requires confirmation before navigation; pending work blocks navigation. Unmounting destroys in-memory view state. Same-account rechecks hide and retain mounted work, while an account change discards it. Building-scoped pending-save markers remain available for authorized reconciliation; interrupted mutations are not replayed.
- The standalone site bundles are still built, but the normal gateway page routes serve the shell. Rollback requires deploying the previous gateway and matching site assets together; independent deployment and mixed-version operation are not supported.

## Navigation and selected building

- Keep `/` for the dashboard, `/people` for People and access, `/users` for existing account-administration links, `/building-control/` for Building Control and `/instrumentation/` for Instrumentation. People and access offers building membership controls and an administrator-only Users section. Existing `buildingId` query parameters and supported local return paths remain usable. API prefixes and `/auth/*` endpoints retain their current meanings.
- Preserve `/building-control/?editDesign=1&buildingId=...` for both in-app navigation and direct visits. Once the selected building and editor role are confirmed, the route opens the editor directly and loads a read-only design snapshot; it does not reconcile pending saves or prompt for MFA. Protected mutations retain their existing server-side authorization and MFA checks.
- Dashboard actions open the selected building's site in the same tab. In a building site, the shared header provides the Buildings link, while the building-first heading links to the other site without requiring another tab.
- Navigation updates browser history and the address bar; Back and Forward restore the corresponding route and building. A direct load, refresh or bookmark of each supported route must serve the appropriate SPA entry and recover the same selection. Gateway fallback must not turn missing assets, API paths or authentication endpoints into successful HTML responses.
- An unknown page URL, including one entered directly in the address bar, shows a clear **Page not found** view with a link back to the main Buildings dashboard. Support keyboard and screen-reader navigation and normal browser history. In-app navigation to an unknown page follows the same behavior and respects unsaved-work guards. Unknown page requests must receive an appropriate HTTP 404 on direct loads; missing assets and API/auth errors retain their own responses rather than displaying this page.
- Treat URL and shell selection as untrusted input. Validate the building identifier, reload or recheck authorized access, and show a useful recovery state for missing, invalid, unavailable or no-longer-authorized buildings; never silently substitute another building.
- Search and marker selection retain the [dashboard filtering and selection rules](multi-building-dashboard-spec.md#building-dashboard-and-map). If a future building switcher selects a building outside the current search, clear the search so that selection is visible in the list and, when available and located, on the map.
- A fresh dashboard without a building selection continues to default to the first authorized building. Represent an explicitly cleared selection distinctly in the URL so refresh, bookmarks and Back/Forward do not silently select the first building instead. The exact representation must preserve existing valid URLs and distinguish a cleared selection from an invalid identifier.
- Announce view changes, set a meaningful page title, and move focus to the new view's heading or another documented target. Keyboard navigation, mobile layouts, loading, errors and reduced-motion behavior must remain usable.

## Proposed workspace UX refresh

**Status: implemented; deployment and live-session validation remain necessary.** The [desktop and mobile UX references](../ux/README.md) illustrate the intended appearance rather than browser evidence. These changes do not merge the independently built microsites or change API authorization.

The [navigation flow](../ux/shell/ux.md#proposed-navigation-flow) and [form and recovery flow](../ux/building-dashboard/ux.md#form-and-recovery-flow) illustrate the corresponding user paths and do not replace the requirements below.

- Replace the sparse signed-out page with a light, responsive landing page: introductory text and a prominent **Sign in** action, a static crop of the sample 3D building, and short descriptions of Building Control, Lighting Instrumentation and design. On mobile, sign-in precedes the image and the capability cards stack. The image must exclude the old menu and connection-status UI, be identified as illustrative rather than live data, and contain no private building data. Package it as a static same-origin asset without loading the interactive 3D engine; preserve the existing sign-in flow, session boundary and content security policy. If the image fails to load, the text and sign-in remain usable.
- Align the shell, Instrumentation and Building Control navigation, page surfaces, typography and controls with the light dashboard theme. Keep the 3D viewport dark, with legible scene overlays and wiring; retain the non-3D control path. Do not remove existing status, access, loading, failure or recovery information to achieve visual consistency.
- On the building dashboard, make switching to any authorized list entry clear and keyboard operable, including entries without coordinates. Each selection control's accessible name includes its building name. Show selection in text as well as color, synchronize it with the marker where available, and update the displayed actions for the newly selected building. The row selection control and its actions must not be nested interactive elements. Preserve search clearing, direct URLs, history, the map privacy notice and list-only option, permissions and unsaved-work guards.
- Display **Building Control**, **Instrumentation** and, for authorized editors and owners, **Edit design** directly with the selected building. Keep detail editing, member management and leave-building under **More**, with their existing role rules and recovery. The control action opens the live viewer. The design action opens the editor directly after role access is confirmed; it does not reconcile pending saves or prompt for MFA on entry. Protected mutations retain their existing server-side authorization and MFA checks.
- Keep the Building Control viewer focused on live monitoring, without an **Edit design** action or proactive MFA warning in its header. The dashboard's authorized **Edit design** action opens the editor directly. Editor exit returns to the live viewer and restores focus to the selected building heading; preserve editor access, revision, uncertain-save fencing, dirty-work and session safeguards. This is navigation, not an authorization bypass.
- Use one compact selected-building heading for each site: building name, site subtitle and cross-site navigation. In Control, place transport status in this heading; editor entry remains the dashboard action. Keep floor navigation and recovery available.
- Present one actionable MFA notice for the same editor access issue, rather than duplicate messages. Recheck access automatically after verification, and retain distinct messages for unrelated errors or uncertain outcomes.
- Before enabling **Edit details**, the dashboard checks building capabilities. An authorized editor or owner opens the fields directly; when MFA proof is missing, **Save details** opens the hosted verification popup. The original page rebinds the same account and rechecks access automatically. Keep the same-account draft there, review it after verification and save explicitly; never automatically replay or save it. A reload does not persist the draft. Report failed checks and changed access with the available recovery path. Building-scoped MFA accepts validated `amr: mfa` or exactly one true `https://devices.example/mfa_authenticated` claim; `mfa_required` alone is insufficient.
- The map privacy notice can be dismissed and reopened using a browser-local localStorage preference. Attribution remains visible when configuration is available; a storage failure keeps the notice visible and reports the failure. Dismissal does not stop imagery or remove list-only and map recovery controls.
- In add-building and edit-details forms, place the building name above a grouped **Optional location** with latitude and longitude adjacent on desktop and stacked together on narrow screens. Align labels, fields and actions, preserve existing validation and error association, and require both coordinates or neither within WGS84 bounds. Do not request device location.

### Action iconography

The approved dashboard direction adds the existing Material UI icons beside visible action labels. This is a presentation change, not a new navigation or authorization mechanism.

| Dashboard action | Icon |
|---|---|
| **Building Control** | Building/settings (`DomainOutlined`) |
| **Lighting Instrumentation** | Lighting (`LightbulbOutlined`) |
| **Edit design** | Edit (`EditOutlined`) |
| **Save details** | Save (`SaveOutlined`) |
| **More** | Downward chevron when collapsed (`ExpandMore`); upward when expanded (`ExpandLess`) |

- Keep text labels visible at all widths; do not replace them with icon-only controls or add decoration to every field.
- Use consistent approximately `20px` to `22px` icons with a small gap, preserving `44px` minimum action targets and responsive wrapping. Icons must not crowd or truncate labels on narrow screens.
- Treat these icons as decorative: hide them from assistive technology and keyboard focus. The visible label remains the accessible name; **More** continues exposing its actual `aria-expanded` state.
- Place the actionable MFA notice next to the task it blocks. Explain that verification uses a hosted popup and that the user returns to review and explicitly save; do not duplicate the same verification notice for details and Building access.
- Keep link-styled **Map privacy** and list-only/reload buttons available after **Dismiss**. Place them beside the single provider-attribution link in the map footer while imagery is visible; hide attribution in list-only, map-error and mobile-collapsed states, but keep the controls available when map configuration has loaded. Do not duplicate attribution in the privacy notice. Hiding the explanation is neither consent nor a request to stop imagery.
- After dismissal, remove the large notice card and hide explanatory copy while imagery is active. Keep the map controls in the footer beside attribution when imagery is visible. Show the queued-request warning when switching to list-only. Keep the invitation banner below the dashboard introduction and above the map/list workspace, including empty and error states. Related icon links and buttons must align in wrapping action groups with consistent gaps.
- Reuse the installed icon package and existing localized labels, button styles, role rules and navigation guards. The [desktop and mobile dashboard references](../ux/building-dashboard/ux.md) depict this direction but are not validation evidence.

### Editing eligibility and verification

Reuse `GET /api/building-control/buildings/{buildingId}/capabilities` to check the server-returned role and `editorAllowed` before enabling details editing. An eligibility check is advisory; every save still checks the token, role, MFA and details revision on the server. Cancel or fence stale checks when the account, building or verification generation changes.

Valid MFA proof in the current access token must not trigger another challenge. No additional freshness window is introduced. A browser flag or ID-token claim alone is not API authorization; the Auth0 Action must issue the documented proof in the access token. Updating the repository or Docker images does not deploy the Action to Auth0; follow the [Auth0 deployment guidance](../technical/development-environment.md).

```mermaid
---
config:
  theme: base
  themeVariables:
    primaryColor: '#1E293B'
    primaryTextColor: '#F8FAFC'
    primaryBorderColor: '#60A5FA'
    lineColor: '#60A5FA'
    edgeLabelBackground: '#1E293B'
    textColor: '#F8FAFC'
---
flowchart LR
  More["Open More"] --> Check["Check current capabilities"]
  Check -->|editor or owner| Edit["Open fields; retain draft"]
  Check -->|failure or access changed| Block["Keep blocked; show recovery"]
  Edit --> Save["Explicit Save details"]
  Save -->|MFA needed| Verify["Open hosted popup"]
  Save -->|verified proof| Server["Server checks token, role, MFA and revision"]
  Verify --> Return["Automatically rebind same account"]
  Return --> Recheck["Recheck current capabilities"]
  Recheck -->|allowed| Edit
  Recheck -->|failure or access changed| Block
  classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
  linkStyle default stroke:#60A5FA
```

Acceptance for the refresh: inspect desktop and narrow-mobile layouts, including `320px`, keyboard selection/focus, zoom and contrast; exercise selecting different buildings with and without coordinates, search and map synchronization, role changes, direct URLs and Back/Forward. Verify each permitted direct action, unavailable access and a single MFA recovery notice, including recovery after failed verification and explicit pending-save reconciliation. Verify that already-authenticated MFA allows saving without another challenge; missing proof triggers verification on Save, drafts survive same-account verification, and failed or stale checks cannot enable a different account or building. Check visible icon labels, collapsed/expanded chevrons and unchanged accessible names. Exercise coordinate validation, conflicts and uncertain outcomes in both forms. Confirm that dismissing or reopening map privacy does not restart or stop imagery and that attribution and recovery controls remain usable. Confirm the landing page is usable without the image, its image contains no live/private data, and sign-in continues through the BFF. Run the existing relevant frontend and integration checks; the concepts are not evidence of those checks.

## Authentication and authorization

- Retain the same-origin gateway/BFF session: the browser receives no access or refresh tokens. The gateway continues forwarding server-held access tokens and enforcing its existing CSRF protections; APIs continue validating JWTs, permissions, membership and MFA independently.
- The shell supplies current account and selection context for presentation, not as proof of authorization. Each privileged API request remains subject to server-side checks. The user-management UI is available only with `accounts:admin`, and its API still enforces permission and MFA.
- On session expiry, account change or revoked access, hide protected content and offer the existing explicit recovery path. Preserve the current same-account unsaved-work behavior during authentication rechecks, and discard retained protected work on account change. Reauthentication and provider sign-out may still use a separate tab where necessary to protect unsaved work; ordinary site navigation must not.
- Recheck identity through `/api/accounts/me` on focus, return to visibility, authentication-required events and relevant SPA transitions. Suspend and hide protected content while identity or access is being rechecked or the check has failed; a boolean session-status response alone does not establish that the account is unchanged.
- The SPA obtains an expected-session context from `/auth/session-context` and supplies it in `X-Expected-Session` on protected API requests and sign-out. The gateway rejects a supplied mismatch before proxying or local/provider sign-out, even if another tab changes the shared cookie before dispatch. A distinguishable mismatch suspends and hides protected content and triggers an identity recheck without replaying the rejected action. Headerless legacy clients remain compatible but do not receive this binding protection. The context is not a credential or a replacement for CSRF checks and API authorization.
- After a successful OIDC callback, including MFA step-up, the gateway atomically revokes the existing session captured when sign-in began before storing the newly validated login. Its old key is carried in protected OIDC state so revocation also works when the browser omits the SameSite=Lax cookie on a cross-site `form_post` callback. If that captured session has already expired or been revoked (including by an overlapping login), the callback fails and the user must restart sign-in; it cannot replace the newer session. The replacement receives a new ticket key and expected-session context with the new tokens; it is not a sliding renewal of the old ticket. Failed provider authentication does not replace the existing session. Initial signed-out flows have no captured predecessor and remain independent; this is not a global single-session policy. Other tabs recheck identity and must not replay rejected actions.

```mermaid
flowchart LR
  Callback["Validated OIDC callback"] --> Remove["Atomically revoke previous session"]
  Remove -->|revoked or first login| Store["Store new ticket and binding"]
  Remove -->|expired or already revoked| Restart["Restart sign-in"]
  Store --> Cookie["Issue replacement cookie"]
  Cookie --> Recheck["Other tabs recheck identity"]
```

- If focus is inside content being hidden for a recheck, move it to a visible shell or recovery control. Restore the prior focus only after the same account and access are verified, the target remains available, and the user has not moved focus elsewhere. On failure or an account change, keep focus on an appropriate visible control rather than restoring it to protected content.
- Frontend modules run as code in the same browser origin and share its trust boundary; they are not security sandboxes. Load only trusted, configured assets, avoid exposing credentials to modules, and review dependency, script-source and content-security policies when the build and delivery mechanism is chosen.

## Microsite integration contract

The versioned contract shared by the shell and each site covers:

- Loading and mounting a site into a designated host region, with the current route, selected building and current account context. A site must handle a building change or declare that it needs a remount; it must not treat client context as authorization.
- Navigation requests and unsaved-work reporting through the shell, so history, route guards and the header remain consistent. The shell owns global navigation; a site owns its internal feature state.
- Unmounting and cleanup of subscriptions, timers, pending requests, map resources and WebGL/3D resources. Repeated navigation must not accumulate active polling, event listeners or graphics contexts.
- Suspension and resumption while a module stays mounted during an account or access recheck. Suspend new protected work, cancel or fence outstanding responses using an account/session generation, and prevent results started under an earlier generation from updating a later account's UI. Resume only after the same account and access are verified; discard old-account in-memory protected state before activating another account.
- A bounded loading/error state, retry and a way back to the dashboard if a module cannot load or mount. Report failures visibly; do not present a stale or partially mounted site as ready.
- Compatible shared libraries and isolated or scoped styling, so one site cannot accidentally change another site's appearance. Explicitly decide how React and shared dependencies are supplied and versioned; do not assume separately built bundles can safely share a renderer.

The contract and delivery choices are summarized in [Implementation notes](#implementation-notes). Standalone bundles are retained for rollback, not exposed as an alternative through the normal gateway page routes.

## Unsaved work and recovery

- A route change, building switch, browser Back/Forward or other shell transition must not silently discard unsaved editor, form or invitation work. The active site reports whether navigation is safe; if not, offer an explicit choice to stay or discard before completing the transition. A cancelled transition leaves the visible view, selected building and URL consistent.
- Document which in-memory state is retained between views and which is destroyed on unmount. If no retained draft is available, do not imply that returning to a view restores it. Reloading or closing a tab still requires an appropriate browser warning where supported and cannot promise recovery.
- Preserve the existing revision, pending-save and reconciliation safeguards. Do not retry an uncertain mutation automatically, discard a pending marker or hide a conflict merely because a view is unmounted or the route changes.
- Cancelling or fencing an in-flight mutation does not prove that the server cancelled it. Preserve its uncertain outcome and never apply its late response to another account or automatically replay it. Retain the existing minimal origin/building-scoped pending-save markers across account changes; after the new account's building access is verified, an authorized user must resolve applicable markers before another save, without seeing the previous account's draft.
- Owner invitation create and revoke attempts use an opaque attempt UUID and a browser marker containing no invitation payload. While browser site data is retained, an uncertain attempt does not trap navigation but blocks further invitation mutations for that building in the same browser until an authorized owner explicitly checks it, including a different owner after the original owner loses access. The API reconciles the attempt transactionally, either observing completion or fencing a late request; it never replays the invitation. The owner must review the refreshed list before taking another action. Storage or reconciliation errors remain visible and block further invitation changes. Clearing browser site data loses the local recovery marker; it does not cancel the original request.
- Member role changes, removals and self-leave use the same non-replaying recovery model with a separate membership attempt and marker. An uncertain update permits navigation and blocks further membership changes for that building in the same browser. An authorized owner explicitly checks the attempt and reviews the member list; a different owner can do so after access is lost. The original account can also check its own self-leave from the dashboard even after the building disappears. To support that recovery, self-leave markers include the building ID and a deterministic account hash, but no member or invitation payload; browser storage is not a confidentiality boundary. Ordinary access or member-list refreshes are not fences. Storage or reconciliation failures remain visible, and clearing site data loses the marker without cancelling the request.
- Retain owner-only drafts during transient same-account checks and MFA recovery; discard them after definitive loss of owner access. An unresolved invitation marker survives that loss without retaining the prior draft.
- On authentication recheck, retain and hide same-account unsaved work as today. Restoring access for the same account can restore it; switching accounts discards it. Module lifecycle and navigation guards must not bypass this behavior.

## Delivery and rollout

The shell/site contract, gateway routes and dashboard integration are implemented. Before deployment, validate the combined experience, including live-session and failure cases. Keep a documented rollback to the separately built page-based sites until the new delivery has been verified; rollback must not invalidate sessions or lose pending-save recovery data.

The current deployment packages all site assets into the gateway image. If independent deployment is later required, define module version compatibility, release ordering, immutable asset caching, rollback and mixed-version behavior first; do not assume independent deployment is already supported.

## Acceptance and validation

- Navigate dashboard → Control → Instrumentation → dashboard in one tab without full-page reloads; retain the selected building, update the URL and title, and support Back/Forward. Test direct URLs, refresh, bookmarked links, user-initiated new tabs and malformed or unauthorized building IDs.
- Enter an unknown page URL directly and navigate to one within the SPA: verify the accessible Page not found view, dashboard link, history and unsaved-work behavior. Direct page requests return HTTP 404; missing assets and API/auth errors keep their own responses.
- Test an explicitly cleared selection separately from a fresh dashboard through refresh, bookmarks and Back/Forward. Exercise the editor deep link through both SPA navigation and direct load; verify role-authorized entry opens directly with a read-only snapshot, protected mutations retain server-side MFA checks, and uncertain-save reconciliation remains explicit.
- Verify dirty editor/forms and in-flight or uncertain saves across navigation, building changes, Back/Forward, session rechecks and account switching. Confirm cancelled navigation keeps the URL, focus and displayed building consistent; no pending save is silently retried or lost.
- Verify session expiry, sign-in/MFA recovery, sign-out, permission changes and direct API denial. Confirm client-side navigation or a loaded module does not bypass gateway CSRF or server authorization.
- Recheck identity on focus, visibility, authentication-required events and SPA transitions. Test a changed account in another tab, including a cookie change between identity verification and protected request or sign-out dispatch: mismatches are distinguishable and rejected before proxying or sign-out, content is immediately hidden and identity is rechecked without automatically replaying the action, and old results cannot affect the new account. Test in-flight mutations and verify that another authorized account must reconcile building-scoped pending markers without seeing the previous account's draft or automatically replaying a mutation.
- Test focus handoff when a recheck hides the focused control, successful same-account restoration without overriding a subsequent user focus change, and failure or account-change recovery without restoring focus to hidden or discarded content.
- Exercise missing, failed and incompatible modules, retry and return-to-dashboard paths. Verify repeated navigation releases polling, event listeners and map/3D resources.
- Test separately built modules together, including dependency/version compatibility, asset routing and any chosen mixed-version/rollback strategy. Verify missing static assets and API/auth routes do not receive SPA HTML.
- Inspect desktop and narrow-mobile layouts, navigation landmarks, keyboard and screen-reader focus, announcements, reduced motion, map privacy notice/attribution and list-only operation. Run the existing relevant frontend, solution and integration checks; real Auth0 and provider behavior require separate evidence.

## Remaining decisions

- If independent deployment is needed, define a compatible-version and rollback policy before enabling it.
- Expand live-provider, accessibility and lifecycle validation; the acceptance list above is not a claim that every scenario has been verified.

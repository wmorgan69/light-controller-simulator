# SPA shell and microsites

## Table of contents

- [Composition and routes](#composition-and-routes)
- [Module lifecycle](#module-lifecycle)
- [Account and session boundary](#account-and-session-boundary)
- [Navigation and recovery](#navigation-and-recovery)
- [Editing and MFA](#editing-and-mfa)
- [Gateway documents and assets](#gateway-documents-and-assets)
- [Build, checks and limitations](#build-checks-and-limitations)
- [Source map](#source-map)

## Composition and routes

The gateway serves one same-origin React shell and separately built Building Control and Instrumentation modules. These are frontend boundaries, not independent release deployments: the gateway image packages both asset sets with the shell. APIs remain separate services. See the [Compose deployment diagram and environment](development-environment.md#purpose-and-boundaries) and [accounts and gateway guide](accounts-and-gateway.md) for identity and API details.

| Browser path | Shell content | Module |
|---|---|---|
| `/` | Signed-out landing or signed-in building dashboard | None |
| `/people` | Users & access: Building access for authorized memberships and administrator-only Users | None |
| `/users` | User management; `accounts:admin` required | None |
| `/building-control/` | Selected building's control workspace | `/building-control/dist/microsite.js` |
| `/instrumentation/` | Selected building's instrumentation workspace | `/instrumentation/dist/microsite.js` |
| Other page paths | Page-not-found view | None |

Trailing slashes are normalized by the shell. Selection is carried in `?buildingId=<uuid>`, not a shell-global persisted selection. The dashboard initially selects the first available building when no selection is specified; `?buildingSelection=none` explicitly records a cleared selection and prevents that initial selection on reload or history navigation. An invalid or inaccessible requested building is unavailable, rather than silently selecting another. A microsite validates the selection with the building API and displays a missing or unavailable state with recovery options instead of its workspace.

The editor deep link `/building-control/?editDesign=1&buildingId=<uuid>` opens the editor after the selected building and role access are confirmed. Dashboard links and confirmed building creation add `returnTo=dashboard`; a confirmed exit then replaces the editor route with the dashboard, retaining the selected building and focusing the dashboard route region. Direct editor URLs without that marker still restore the live viewer and focus its building heading. Changing building selection clears both editor query markers. If another draft or pending operation blocks navigation after creation, the dashboard retains its work, confirms creation and offers a link to the editor. An uncertain creation never navigates automatically or retries. The editor reads a saved-design snapshot without reconciling pending saves or prompting for MFA; protected mutations remain explicitly user-initiated and server-authorized.

On viewports at least 1200 CSS pixels wide, the borderless icon-only **Split view** button shows Control and Instrumentation side by side for the same selected building. The other-site links are hidden while both panes are visible and return in single view. The button has an accessible name and its tooltip changes to **Exit split view** when active. When the current building header is unavailable, the button appears above the workspace instead. The button returns to the original single view; navigating to another route, opening the design editor, or narrowing the viewport exits split view. Split view is not stored in the URL or persisted. Each pane retains its own loading, access checks and recovery states.

The shared account menu exposes **Users & access** to signed-in accounts without granting global administration. Its `/people` destination defaults to **Building access** and preserves the current building query. A bounded authorized-building read offers all current memberships through the **Building** selector; an unavailable, nonmember or invalid explicit selection is not silently replaced. Without an explicit selection it selects the first sorted authorized building. The reused membership component independently rechecks the server role: every member can confirm leaving their own building, while only owners load member-management and invitation controls or their APIs. Existing confirmation, last-owner, MFA and recovery policies remain unchanged. Owners can also use the dashboard's **More → Manage access** link; other members use **More → Building access**. Access forms are no longer embedded in building details. Pending self-leave recovery remains available on Users & access and the dashboard even after the building disappears from the catalogue.

People and access lists use bounded pages of 50 visible rows. The Users view requests one 50-account page at a time and uses the returned `offset`, `limit` and `total` to report its range and enable Previous/Next. Owner member and pending-invitation lists request one extra row to determine whether another page exists; the member and owner-invitation APIs also return an exact `X-Total-Count`. Invitees' pending invitations use the extra row for continuation because that list has no total-count header. Page requests are scoped to the selected building and retain the endpoint's authorization checks; they do not imply access to records on other pages or buildings.

Only `accounts:admin` accounts see or mount **Users** at `/people?section=users`; a non-administrator deep link is denied without requesting global account APIs. `/users` remains administrator-only for existing links. **Invite to application** can grant the separate `buildings:create` permission; this makes the invitee owner of buildings they create, but grants no access to existing buildings. Owners use **Invite to building** to grant access to their own buildings. Administrator permission does not imply building ownership or membership; an administrator with an explicit viewer, operator or editor membership retains that membership's self-leave action, without gaining owner controls. Building changes and section links use the shared navigation guards; same-account suspension retains owner drafts while access is rechecked, and confirmed ownership loss removes owner-only forms.

```mermaid
flowchart TD
    Menu("Account menu: Users & access") --> People("/people")
    More("More: Manage access or Building access") --> People
    People --> Access("Building access: selected authorized membership")
    People --> Admin{"accounts:admin?"}
    Admin -->|Yes| Users("Users: global account administration")
    Admin -->|No| Denied("No Users controls or account-admin requests")
    Access --> Leave("Every member: confirm self-leave or check pending leave")
    Access --> Owner{"Server role is owner?"}
    Owner -->|Yes| Manage("Manage other members and invitations")
    Leave --> Checks("Existing membership, last-owner and MFA API checks")
    Manage --> Checks
    classDef shell fill:#1E293B,stroke:#60A5FA,color:#F8FAFC
    class Menu,People,More,Access,Admin,Users,Denied,Leave,Owner,Manage,Checks shell
    linkStyle default stroke:#60A5FA
```

## Module lifecycle

![Module lifecycle: the shell loads a module, validates its contract and mounts it; after the stylesheet and React content are ready it updates or suspends the module, and unmounts it on exit or failure. A failed load offers retry.](../assets/diagrams/spa-shell-lifecycle.svg)

Readable sequence: select a site route, import and validate the module, mount it and wait for readiness, then update or suspend it as account state changes. Exiting unmounts it. Import, mounting or runtime failure leads to an error with retry; retry starts a fresh load. The vertical diagram is sized for narrow screens; a [full-size diagram](../assets/diagrams/spa-shell-lifecycle.svg) is also available.

The shell dynamically imports the selected module and checks contract version `1` and its `mount` function. `mount(host, { active, accountGeneration })` returns a handle with `ready`, `failure`, `update(options)` and `unmount()`. The shared implementation allows one mount per module, loads a site-specific stylesheet, renders a separate React root and resolves readiness after content mounts. Styles are scoped to the module region; Emotion styles use a site-specific cache.

The host updates `active` during account suspension and resumes; the generation keys protected content. Route exit, retry or failure unmounts the root and removes the module's region, stylesheet and injected styles. Load, contract, stylesheet, render and update failures produce an error state with retry and a dashboard link. The initial import and readiness share a 15-second timeout; retry imports a cache-busted module URL. A module also reports failures after readiness. These client boundaries are not authorization checks.

## Account and session boundary

The shell installs the shared navigation and fetch binding before rendering. The account boundary rechecks identity on focus, return to visibility, authentication-required events and pathname transitions. Initial sign-in opens Auth0 in a separate, isolated browser popup; the shell polls only the same-origin boolean `/auth/session` endpoint while it is open and bootstraps the account after successful completion. Popup blocking, closure and timeout provide retry and a full-page fallback. Successful popup completion installs the same HttpOnly session cookie and returns a nonce-CSP page that closes itself; no tokens or cross-window messages are used. It hides and makes protected content inert during verification, failure or sign-out. Same-account content can remain mounted while suspended; a different account replaces retained protected state. Site-specific work is also suspended or fenced against stale responses. The server remains authoritative for account status, membership, permissions and MFA.

Sign-out checks the existing navigation guards before posting the CSRF-protected local logout request: pending work blocks it and dirty work requires confirmation. It hides protected content, discards the retained subtree after successful local logout, and replaces the current tab with the returned identity-provider logout URL; it never opens another tab or depends on popup permission. Provider logout returns to the root landing page with a neutral "You've signed out" status. The `signedOut=1` return marker is removed from the URL on arrival and is presentation-only, not proof of provider logout or an authentication decision. The notice clears after successful reauthentication. Failures still report whether local sign-out could be confirmed. Normal browser history is preserved; sign-out does not clear it, and returning to a protected route requires authentication.

Temporary account rechecks remember page and independently scrolled panel positions in memory. Same-account recovery on the unchanged URL restores them without scrolling focus transfers; nested building checks can finish before their retained panels are restored. Coalesced checks keep the original position. Navigation, sign-out, an unsuccessful account check, identity or account-permission changes discard it. Wheel, touch scrolling, keyboard focus navigation or activation, scroll-navigation keys outside text controls, or a pointer action after protected content reappears cancel pending restoration rather than overriding the user's next action. Revalidation and hidden/inert protection are unchanged.

Bootstrap reads `GET /auth/session-context`, then `GET /api/accounts/me` with the returned `X-Expected-Session`; it checks that the account ID matches. The binding adds that header to same-origin `/api` requests and `/auth/logout`. The gateway checks a supplied binding before forwarding or signing out. A mismatch returns HTTP `409` with `session_context_mismatch`; the shell suspends, rechecks identity and does **not** replay the rejected action. A `401` also triggers rechecking. In-flight responses from a superseded generation cannot be used as current results. Headerless legacy clients remain accepted and lack this binding protection. The binding is not a credential and does not replace CSRF checks or API authorization; tokens remain server-side.

## Navigation and recovery

Ordinary same-origin page links use history navigation without reloading; modified clicks, downloads, external links and resource/API/authentication paths retain normal browser behavior. Back and Forward participate in the same guard. A dirty form asks before discarding work; an in-flight operation blocks navigation. Browser unload uses the browser's own warning for either state.

Programmatic navigation from separately bundled microsites requests the shell's installed navigator through a synchronous `devices:navigation-request` event. The shell remains the history-index and guard owner; standalone clients without a shell listener use their local navigator. Editor exit therefore preserves the shell's Back/Forward bookkeeping rather than replacing it with a microsite-local index.

Unsaved drafts are in memory, not persisted across reload or close. Same-account verification can retain them, but an account change discards the previous account's protected work; definitive loss of owner access discards owner-only drafts. Recovery markers in browser local storage fence uncertain operations without storing those drafts: building-details markers track revision, editor markers track expected revisions, and invitation and membership attempts track identifiers needed for reconciliation. Self-leave markers include a building ID and hashed account ID; hashes are not secrets or authorization. Storage, Web Locks or cryptographic support failures can prevent safe recovery. Check the relevant outcome and reconcile explicitly rather than automatically retrying a mutation. The editor also supports a user-initiated recovery export; this is separate from automatic draft persistence.

## Editing and MFA

For building details, the dashboard requests `GET /api/building-control/buildings/{buildingId}/capabilities` before enabling **Edit details**. Authorized editors and owners open the fields directly and prepare a local draft; **Save details** initiates an Auth0-hosted popup when MFA proof is missing. This preflight is advisory, and the server checks every save. On completion, the account session and capabilities are rechecked automatically; review the retained same-account draft and save explicitly. A blocked, cancelled or failed popup offers **Verify** for recovery without replaying a mutation. Closing or reloading the page does not retain the in-memory draft.

Building-scoped authorization accepts validated access-token `amr: mfa` or exactly one `https://devices.example/mfa_authenticated` claim equal to `true`. `mfa_required` alone, a browser flag or an ID-token claim does not establish this proof. No additional MFA freshness window is imposed for this check. Other permission policies may differ; see [accounts and gateway](accounts-and-gateway.md) and the [accounts and sign-in specification](../plans/accounts-and-sign-in-spec.md). The Auth0 Action must issue the required access-token proof and be deployed and attached in the tenant separately; rebuilding the repository or images does not deploy it. Follow the [Auth0 setup instructions](development-environment.md#auth0-setup-and-first-administrator).

## Gateway documents and assets

The gateway serves the shell document publicly at `/`, `/people`, `/users`, `/building-control/` and `/instrumentation/`; protected data and operations still require authorization. Shell assets use `/dist/`, including `/dist/cesium/`; each site uses its own `/building-control/dist/` or `/instrumentation/dist/` assets. Public `GET /map/config` returns map tile and attribution configuration. Auth endpoints and `/api/building-control/*`, `/api/instrumentation/*` and `/api/accounts/*` retain their own routes and security.

An unknown document navigation accepting HTML receives the shell with HTTP `404`, allowing its not-found view; missing assets and reserved `/api`, `/auth`, `/internal`, `/map` and asset paths do not become successful shell documents. Unknown nested site document paths likewise return shell HTML with `404`, while missing site assets return `404` without shell HTML. This behavior applies to GET/HEAD document navigation; other requests are not converted into successful pages.

## Build, checks and limitations

Run from the repository root with dependencies already installed. These are available package scripts, not a claim that they were run for this documentation change:

```powershell
npm run build
npm run typecheck
npm run lint
npm run test:components
npm run test:standalone
```

`npm run build` typechecks and builds simulator, instrumentation and shell; each site build also emits its microsite entry. See the [development guide](development-environment.md) for environment setup and deployment. Component tests do not establish live Auth0 behavior, cross-tab session replacement, deployed asset compatibility, browser rendering or responsive/accessibility behavior. Validate those in the intended environment, including mixed-version and rollback handling; the [SPA specification](../plans/microsite-spa-spec.md) lists acceptance scenarios. No independent deploy or cross-version compatibility guarantee is implied.

## Source map

- [Shell routing](../../src/shell/ui/frontend/app.tsx), [module host](../../src/shell/ui/frontend/site-host.tsx), and [dashboard](../../src/shell/ui/frontend/dashboard.tsx).
- [People and access](../../src/shell/ui/frontend/people-access.tsx), [building membership](../../src/shell/ui/frontend/building-members.tsx), and [global Users](../../src/shell/ui/frontend/users.tsx).
- [Module contract](../../src/shared/frontend/microsite-contract.ts), [building selection](../../src/shared/frontend/building-selection.ts), [building boundary](../../src/shared/frontend/building-site.tsx), [navigation](../../src/shared/frontend/navigation.ts), [account boundary](../../src/shared/frontend/account.tsx), [initial sign-in popup](../../src/shared/frontend/sign-in-popup.tsx), and [session binding](../../src/shared/frontend/session-binding.ts).
- [Control entry](../../src/building-control/ui/frontend/microsite.tsx), [instrumentation entry](../../src/instrumentation/ui/frontend/microsite.tsx), [Vite build](../../vite.config.js), and [gateway image](../../Dockerfile).
- [Gateway pipeline](../../src/gateway/Program.cs), [SPA documents](../../src/gateway/Services/SpaDocumentEndpoints.cs), [session binding](../../src/gateway/Services/SpaSessionBinding.cs), [shell endpoints](../../src/gateway/Services/ShellSiteEndpoints.cs), and [MFA claim checks](../../src/shared/Devices.Security/PermissionAuthorization.cs).
- [SPA component tests](../../tests/shell/ui/spa.component.test.tsx), [module-host tests](../../tests/shell/ui/site-host.component.test.tsx), and [gateway document tests](../../tests/gateway/Devices.Gateway.Tests/SpaDocumentEndpointsTests.cs).

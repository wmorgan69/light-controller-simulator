# UAT: dashboard, split view, traffic and room resizing

## Scope and evidence

This acceptance guide describes the `uat` branch prepared on 3 December 2026,
including the staged changes on top of `d8df50b3` and the branch's earlier map
refinements relative to `main`. It is a test script, not a declaration that all
manual acceptance cases have passed. Record the deployed commit, browser,
viewport, account role, result and defect reference for each case.

The branch updates building creation and status, map privacy and layers,
side-by-side monitoring, editor room resizing, invitation administration,
pagination and application-level traffic observations. See the
[demo gallery](../demo.html), [current screenshots](../assets/screenshots/),
[technical guides](../README.md#documentation-map) and
[design evolution](../ux/design-evolution.md).

The refreshed recordings use real isolated application services and PostgreSQL
with a fictional administrator and the test OIDC issuer. They do **not** establish
live Auth0 sign-in/MFA, real email delivery, invitation acceptance, production
readiness or complete accessibility compliance. Earlier design assets remain
historical; current browser captures are the final implemented visual reference.

## Preparation

- Follow the [development setup](../technical/development-environment.md).
  Use the deployed origin (normally `http://localhost:5080/`), not a direct API
  port. Do not deploy the test issuer as a production authentication option.
- Use an authorized administrator/building creator and separate owner, editor,
  operator and viewer test accounts as appropriate. Building ownership and global
  account administration are different permissions.
- Use disposable buildings and fictional invitation addresses. Obtain approval
  before sending real email or changing another person's membership.
- Test desktop at `1440 x 1000`, narrow mobile at `390 x 844` and `320 x 844`,
  and immediately either side of the `760px` and `1200px` breakpoints.
- For map checks, configure a permitted provider/key and retain visible provider
  attribution. Reset only this site's map preference when checking first use.
  Do not reset a shared database or other users' browser data.

## Acceptance cases

| ID | Action | Expected result |
|---|---|---|
| UAT-01 | Sign in from the landing page and follow a permitted local return path. Sign out and sign in again. | Authenticated account navigation replaces Sign in; unauthorized API access is not exposed as valid data. Unsaved work and cross-account changes follow the documented recovery rules. |
| UAT-02 | On first use, expand Map privacy details; choose Use list only. Later reopen Map privacy and load the map. | Provider disclosure is available before loading imagery. List-only supports all building actions without new imagery requests. Already queued requests may finish when imagery is stopped. Preference-write failures are explicit. |
| UAT-03 | With MapTiler configured, switch Road/Satellite using Layers, then select another building. | Imagery changes without losing the map position or selection. Provider/data credits are visible while imagery loads or is active; list and privacy controls remain usable if imagery fails. |
| UAT-04 | Add a building with a name and optional coordinate pair. Try one missing coordinate and out-of-range values. | Valid creation opens the blank design editor directly. Invalid input is explained. Exiting returns to the dashboard when opened by this flow; an unsaved draft is not represented as a saved active design. |
| UAT-05 | Save a one-floor studio; separately activate the optional four-floor template. Search and select both from the dashboard. | Floor counts reflect the saved active designs. Selection, search and authorized actions remain consistent; no unsupported status is shown as healthy. |
| UAT-06 | Cause a sensor fault, clear it and inspect the corresponding dashboard card. | The building's current operational/fault state and affected-controller wording update from telemetry. Loading/unavailable/offline states are distinguished from a confirmed fault or healthy state. A faulted controller is not automatically an offline controller. |
| UAT-07 | Open either site at desktop width and activate Split view. Select Floor 3 before splitting, or use Floors & scenarios inside the Control pane. Toggle Collaboration Space presence. | Both panes refer to the same building. The template shows one occupied room and six lights on after telemetry arrives; both panes remain independently usable. Cross-site navigation links are omitted inside split view. |
| UAT-08 | In split view, focus the secondary pane and narrow below `1200px`. Reopen at desktop width; separately open Edit design from the dashboard. | Narrowing closes split view with an announcement and sensible focus recovery. Split view is unavailable below `1200px` and while editing; reopening the desktop layout does not silently reopen split view. |
| UAT-09 | In a blank `24 x 12m` building, add a `14 x 8m` room and drag its bottom-right resize handle to `16 x 10m`. Undo, reselect the room, redo and reselect. Save and reload. | Dimensions and plan geometry agree; undo/redo restore the corresponding sizes. The saved design persists after reloading. The editor does not resize the entire building when resizing a room. |
| UAT-10 | Focus the room resize handle and press Enter or Space; edit dimensions in Properties. Try shrinking past a sensor/light or leaving a door off its boundary. | Keyboard activation focuses room dimensions. Unsafe reshaping is rejected with a meaningful error rather than losing fixtures; other validation issues prevent saving. Pointer cancellation does not commit a partial resize. |
| UAT-11 | Make an unsaved editor change; perform a protected save that requires hosted MFA. Complete verification and return. | The draft survives same-account verification. Nothing is saved automatically; explicitly retry Save and activate. Definitive loss of access and account switching do not expose another account's draft. |
| UAT-12 | Open Lighting Instrumentation and observe traffic for over ten seconds. Change presence and inject a sensor fault. | Separate lanes show observed MQTT heartbeats/other messages, per-second HTTP outcomes, first-observed faults and observed transitions to occupied. Controller status is a current snapshot, not inferred from lane gaps. A missing observation is not a failure or zero. |
| UAT-13 | Pause traffic, inspect its controller/HTTP/interval/fault/presence detail tables and filters, then resume. | The paused view stays fixed and resumes with current observations. Tables provide a non-visual alternative. Incomplete history and delayed fault history are identified. Fault markers do not prove clearance; this is not packet capture or a utilization chart. |
| UAT-14 | As an owner, open Users & access, or choose More actions then Manage access on a building. Page through members/invitations, modify a member and send/revoke a fictional invitation. Use more than one page of fixtures. | Pagination totals and boundaries match server state; shrinking lists recover to a valid page. Member editing is explicit. Viewer/operator/editor accounts cannot perform owner-only changes, including by direct API calls. The last-owner safeguards remain enforced. |
| UAT-15 | As an administrator, inspect Users and resend a completed pending invitation; retry immediately. Try an active, missing or incomplete invitation. | Resend requests accepted by the provider return accepted, not delivered. The 60-second cooldown and non-pending/incomplete/not-found cases are distinguished. Retry after provider uncertainty is not represented as a delivered email. |
| UAT-16 | Complete key workflows using the keyboard at desktop and mobile widths; open/close drawers, scroll wide tables and inspect error/retry states. | Focus is visible, controls have meaningful names, drawers recover focus, text wraps, and only designated tables/timelines scroll horizontally. No page-level horizontal overflow or hidden essential actions. Record unverified assistive-technology/contrast states separately. |

## Data flow under test

```mermaid
flowchart LR
    C["Building Control pane"] -->|"authorized mutation"| A["Building Control API"]
    A -->|"returned authoritative state"| C
    A -->|"MQTT telemetry / HTTP snapshot"| T["Instrumentation"]
    T -->|"current state and observed traffic"| I["Instrumentation pane"]
    S["Shell: same selected building"] --> C
    S --> I
    classDef node fill:#1E293B,stroke:#60A5FA,color:#F8FAFC
    class C,A,T,I,S node
    linkStyle default stroke:#60A5FA
```

The shell composes two microsites; it does not embed iframes or bypass API
authorization. Traffic buffers are bounded, process-local observations, not a
durable network audit. See [Instrumentation](../technical/building-instrumentation.md)
and [shell hosting](../technical/spa-shell.md) for precise limits.

## Results and release decision

Record pass/fail/blocked per case, including expected versus actual results and
the exact deployed commit. Attach safe captures without credentials or personal
data. Automated validation and independent-review results belong in the PR and
do not replace business acceptance.

Known boundaries include live Auth0/email checks, mobile/assistive-technology
coverage beyond the recorded evidence, and the separately documented unverified
Kiri proxy rollout. Existing durable telemetry event retention is not bounded by
the in-memory 500-event view; this branch does not add a database retention policy.
Do not sign off production operation based only on these demonstrations.

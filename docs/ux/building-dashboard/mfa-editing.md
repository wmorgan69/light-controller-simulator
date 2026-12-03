# Building editing and save-time verification

## Design and status

The approved [interactive UX concept](mfa-editing.html) demonstrates the intended interaction with fictional data. Open it in a browser and switch between **MFA already completed** and **Verification needed**. Approach A illustrates the preferred hosted verification popup; approach B illustrates the same-tab fallback. The prototype does not authenticate, accept codes or save changes.

Approach A is the implementation target. Approach B remains a comparison design, not a claim that same-tab fallback or cross-navigation draft persistence is implemented. A blocked popup must always offer clear recovery; enabling same-tab fallback additionally requires the draft-safety rules below.

The popup is drawn as a dialog for comparison within one prototype page. In the application, credential entry must remain on the Auth0-hosted page in a separate secure window, not in an application-owned code form or an embedded frame. Auth0 controls the available verification methods and the hosted page's actual appearance; the illustrated authenticator code is not a guarantee of a particular tenant configuration.

Implementation and live tenant verification are separate: successful mock or component flows do not establish that the deployed Auth0 Action issues the required access-token proof.

## Intended interaction

![Save-time verification flow: authorized users open and change a local draft immediately. Save reuses valid MFA or requests hosted verification; returning from verification never submits the draft.](mfa-editing-flow.svg)

1. **Edit details** immediately shows the populated name and optional location fields for an authorized editor or owner. Opening the form or changing its local draft must not require MFA.
2. **Edit design** goes directly from the dashboard to the floor-plan editor, without an intermediate **Open building editor** action. Loading its authorized read-only snapshot must not reconcile pending mutations or advance a revision.
3. **Building Control** opens the normal live viewer, without an **Edit design** header action or a proactive MFA banner. Keep real authorization failures for user-initiated restricted operations visible.
4. On an explicit **Save details** or design **Save and activate**, enforce the existing server-side role, revision and MFA checks. Reuse valid proof in the current access token without another challenge. No additional freshness window is introduced.
5. If required proof is missing, initiate the existing secure Auth0 verification flow from a deliberate save or verification interaction. Keep the form and same-account draft in the original page. Show one concise progress/recovery state, not duplicate verification panels.
6. On successful same-account verification, rebind the browser session and automatically recheck access. Return to the existing draft for review and another explicit **Save**. Do not require a separate **Refresh access** on the successful path, and never replay the earlier save.
7. An account change or definitive loss of editing permission discards the previous protected draft. A failed, stale or cancelled verification response cannot authorize another building or account. Conflict and uncertain-save recovery remain separate explicit operations.

Membership management belongs behind a separate **Manage access** action. Opening **More** or **Edit details** must not eagerly load a member-management panel or ask for verification on its behalf. Member, invitation and role operations retain their own authorization; completing verification never grants blanket permission or replays those operations.

## Recovery

| State | User experience |
|---|---|
| Checking access | A short, announced state while loading authorized data or checking a save. Missing MFA alone does not hide an otherwise authorized local editor. |
| Verification in progress | Keep the dashboard and draft. Explain that verification is in the secure sign-in window; provide a way to return to it or cancel. |
| Popup blocked | The current flow explains what happened and offers a deliberate popup retry; it does not provide a same-tab fallback. Do not silently leave a disabled editor. |
| Cancelled, denied or timed out | State that verification was not completed and nothing was saved. Preserve the same-account draft and offer retry. |
| Verified, but required proof still missing | Explain that saving could not be verified and provide recovery while retaining the same-account draft. Do not loop challenges or treat a client flag, ID-token proof or the legacy `mfa_required` marker as access-token MFA proof. |
| Access lost | Explain the access change. Do not mislabel a role or membership denial as a request to repeat MFA. |
| Account changed | Remove the previous account's protected draft and load the new account's current state. Never apply the old verification result. |

If a same-tab fallback is introduced later, it will navigate away from the original page and must not promise to retain in-memory drafts across that navigation. It must be used before edits exist or require the existing explicit discard/navigation guard; durable draft persistence is not introduced by this design.

## Layout and accessibility

- Keep invitations between the dashboard introduction and the map/list workspace.
- Place link-styled **Map privacy** beside the single provider-attribution link in the map footer. Put **Stop loading map** in the privacy notice and retain **Load map imagery** in the notice while stopped. Keep privacy accessible in renderer-error and mobile-collapsed states; hide attribution whenever the map is not visible.
- Align mixed icon links and buttons in wrapping action groups with consistent gaps and intended heights. Keep visible action labels, meaningful accessible names and at least 44 CSS-pixel targets.
- Check desktop, 320px mobile and both sides of the 760px breakpoint. Preserve reading order and avoid page-level horizontal overflow.
- Keep keyboard focus in an active dialog/window appropriately. On cancellation, restore focus to the initiating save or verification action; after successful verification, return focus to the preserved form and make the required explicit save clear.
- Announce progress and failures without duplicate alerts from neighboring access panels. Respect account suspension and stale-response fencing.

## Validation boundaries

The interactive concept is a design reference, not deployed evidence. Production acceptance requires an actual Auth0 session with and without previously completed MFA, success and cancellation, blocked-window recovery, account replacement, stale completion, expired sessions, missing proof, changed roles and a failed access recheck. Confirm that opening either editor neither starts verification nor mutates server state, **Manage access** stays closed until requested, the ordinary viewer has no editor/MFA banner, verification never replays a mutation, and no token or authenticator code is passed to the application page.

See the [dashboard UX](ux.md), [SPA specification](../../plans/microsite-spa-spec.md), [SPA technical guide](../../technical/spa-shell.md) and [Accounts/gateway guide](../../technical/accounts-and-gateway.md) for the surrounding implementation and security boundaries.

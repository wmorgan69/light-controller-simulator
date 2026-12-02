# Self-service sign-up, building allowance and map consent

**Status: proposed; not implemented.** This specification allows users to register without an invitation, create up to 10 buildings each, and optionally enable third-party map imagery. It supersedes the invite-only onboarding decision and automatic map loading in the [accounts specification](accounts-and-sign-in-spec.md), and the use of a deployment-wide allowance as the user's building limit in the [multi-building specification](multi-building-dashboard-spec.md). Those documents describe the current implementation until this proposal is delivered.

## Table of contents

- [Product decisions](#product-decisions)
- [Current baseline](#current-baseline)
- [Registration and account provisioning](#registration-and-account-provisioning)
- [Building creation allowance](#building-creation-allowance)
- [Invitations and shared access](#invitations-and-shared-access)
- [Optional map consent](#optional-map-consent)
- [API and persistence changes](#api-and-persistence-changes)
- [Capacity and deployment](#capacity-and-deployment)
- [Delivery sequence](#delivery-sequence)
- [Validation and acceptance](#validation-and-acceptance)
- [Related documentation](#related-documentation)

## Product decisions

| Area | Proposed behavior |
|---|---|
| Account registration | Auth0 self-sign-up; no application invitation required. |
| Email verification | Required before activating a new self-registered local account. |
| Building creation | Every successfully onboarded self-registered user receives `buildings:create`, without administrator permissions. |
| Allowance | At most 10 persisted buildings created by each local user account. |
| Shared buildings | Buildings created by someone else do not consume the recipient's allowance, even when the recipient becomes an owner. |
| Ownership | Creation gives the creator owner membership; later membership changes do not change the original creator or release their allowance. |
| Invitations | Grant access to a particular building and role, not permission to register. |
| Map imagery | Explicit, optional opt-in during first-login onboarding; refusal never blocks building creation or shared access. |
| Consent location | In the application immediately after Auth0 sign-in, not a customization of the hosted Auth0 sign-up form. |
| Existing accounts | Preserve identity, account status, buildings, memberships and invitations; existing Auth0-only users can complete onboarding on a subsequent sign-in. |

The 10-building allowance counts creation, not current ownership or list length. A user can create 10 buildings and also access additional buildings shared with them. Creating another Auth0 identity must not automatically merge with an existing local account or reset that account's allowance.

## Current baseline

- The application synchronizes only identities already linked to a local account; an unknown identity is rejected rather than provisioned. Auth0 showing a sign-up option does not currently imply application access.
- The gateway already performs account sync, repairs trusted account metadata and verifies refreshed tokens before establishing its server-side session. Browser tokens remain server-side.
- Auth0 provisioning already defines a Building Creator role with only `buildings:create`; automatic self-registration assignment is not implemented.
- Building creation already obtains the creator's local account ID through trusted Accounts lookup and commits the building, owner membership, initial design and audit event together.
- `BuildingControl:MaxBuildings` and `Telemetry:MaxBuildings` currently use the deployment-wide `BUILDING_LIMIT`, defaulting to 10. This is a resource bound, not a per-user allowance.
- The map currently loads imagery automatically. A privacy notice and list-only control are not equivalent to prior opt-in.
- There is no building-deletion workflow in scope. Membership changes and leaving a building cannot be used to recover creation slots.

## Registration and account provisioning

### User flow

1. The signed-out shell offers **Sign in** and **Sign up**, both using the existing gateway OIDC flow. Sign up selects Auth0's registration screen; passwords never pass through application APIs.
2. Auth0 registers and authenticates the identity. If email verification is incomplete, the gateway shows a clear verification-required state without granting application access. The user verifies through Auth0 and explicitly tries sign-in again.
3. On a verified first sign-in, Accounts provisions the local account and its identity link, then completes trusted identity metadata and Building Creator role provisioning.
4. The gateway obtains and validates a token containing the correct local account claim and `buildings:create` before creating a usable session.
5. The shell offers optional map consent. The dashboard then shows **Create your first building**, remaining creation allowance, and any pending building invitations.
6. Creating a building selects it and grants its creator owner membership. Existing owner/editor operations still require MFA step-up and an explicit retry.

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
flowchart TD
  Entry("Sign in or sign up") --> Auth("Auth0 authentication")
  Auth --> Verified{"Trusted verified email?"}
  Verified -->|No| Verify("Verify email and retry sign-in")
  Verified -->|Yes| Account("Provision or synchronize local account")
  Account --> Permission("Complete trusted metadata and creator permission")
  Permission --> Session("Validate token and establish BFF session")
  Session --> Choice("Optional map consent")
  Choice --> Dashboard("Building list and invitations")
  Dashboard --> Create("Check creator allowance and deployment capacity")
  Create --> Commit("Commit building and creator owner membership")
  classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
```

### Identity and failure rules

- Accept only the configured, validated Auth0 user issuer/audience and supported user identity flow. Machine tokens cannot provision accounts.
- Identify an account by trusted issuer and subject. Require valid profile data and trusted verified-email evidence for self-registration; do not trust browser-supplied metadata.
- Create the local account and identity link atomically, using existing uniqueness constraints, UUIDv7 keys and audit patterns.
- Concurrent first sign-ins and callback retries for one identity must resolve to one account. Do not create another account after a partial provisioning failure.
- An email collision with another account or identity requires an explicit conflict/recovery path. Never attach an unknown identity to an existing account solely because email addresses match, even if verified.
- Preserve explicitly linked invited-account activation. Do not reactivate a disabled account or bypass pending revocation.
- For identity conflicts, offer **Sign in with your existing account** and administrator-assisted recovery, without exposing another identity's profile or confirming its existence on a public lookup. A disabled-account message explains that access cannot be restored by signing up again and directs the person to an administrator. No self-service account merging or automatic re-enabling is introduced.
- External Auth0 writes cannot share the PostgreSQL transaction. Persist minimal provisioning progress so metadata repair and creator-role assignment can safely resume after failure. No usable session is issued until required provisioning is verified.
- Use the trusted Auth0 Management API and configured Building Creator role ID. Never accept a requested role from the browser. Scope this work to initial onboarding; subsequent sign-ins must not silently restore permissions deliberately removed by an administrator.
- Verify that account-claim repair and creator-role assignment are reflected in the resulting token. Exercise the current MFA Action and refresh behavior; if token renewal cannot complete, return a retryable sign-in failure rather than a success-shaped session.
- Audit onboarding outcomes without tokens, passwords, email addresses or sensitive profile payloads.

## Building creation allowance

### Counting and enforcement

- The fixed product allowance is **10 buildings created per local user account**.
- Count persisted `control.building` rows using the immutable `created_by_user_id`, not owner memberships, invitations or the membership-filtered dashboard list.
- Creation continues to derive the creator from the authenticated trusted Accounts lookup. Request JSON cannot select a creator or allowance.
- Serialize the creator count check and building insert in PostgreSQL. Reuse the existing catalog serialization mechanism where practical; the check, initial design, owner membership and audit event must share one transaction.
- With 9 buildings, two concurrent valid creation requests can produce at most one additional building. With 10 buildings, every additional request fails without a new building, membership, design or success audit event.
- Leaving, demoting or removing a creator's membership does not alter `created_by_user_id` or free a slot. Granting another person owner access does not consume their allowance.
- Retain existing buildings if a creator already has more than 10 at rollout. Show zero remaining slots and refuse further creation; do not delete buildings or prevent authorized access.
- Legacy rows without a trusted creator must not be guessed from current membership or assigned to a user automatically. They still count toward deployment capacity; any attribution requires a separate reviewed migration.
- Building deletion and slot recovery are out of scope. A future deletion feature must specify how it affects this allowance.

### API and UI contract

- Keep the existing creation request shape: name and optional paired WGS84 coordinates.
- A creator at their allowance receives `409` with proposed problem type `urn:devices:problem:user-building-limit-reached`. This differs from the existing deployment capacity problem.
- Add an authenticated user-only `GET /api/buildings/creation-allowance` endpoint, exposed through the existing Building Control gateway prefix. Proposed response: `{ "limit": 10, "createdCount": 3, "remaining": 7 }`. Counts include all buildings attributed to this creator, even if no longer visible to them; no other user's counts or building details are returned.
- At or above the allowance, `remaining` is zero. Distinguish loading/unavailable allowance from a verified count; do not invent remaining capacity on failure.
- Display **3 of 10 buildings created** separately from shared building counts. At the limit, explain why creation is unavailable while keeping shared access and invitations usable.
- Counts guide the UI, not authorization. The creation endpoint rechecks the allowance authoritatively, and the UI handles a concurrent limit response.
- Preserve uncertain-creation recovery: refresh and inspect current state, do not automatically replay a creation request after a timeout.

## Invitations and shared access

- Owners continue inviting people to a specific building with viewer, operator, editor or owner access. Existing expiry, confirmation, MFA, audit and last-owner safeguards remain unchanged.
- Existing local users receive a building invitation without another account being created or a password-reset invitation being sent.
- A person without a local account can complete normal self-sign-up and then accept the building invitation using a verified matching email. Registration does not auto-accept it.
- Building invitation notification emails and tokenized links remain out of scope. After creating an invitation, show the inviter instructions to share the application's public sign-in/sign-up URL and tell the recipient to use the invited email address. The recipient verifies that email, signs in and finds the pending invitation on the dashboard; no invitation token or personal data is added to the shared URL.
- Handle existing Auth0-only identities without blindly linking them during invitation provisioning. They must complete authenticated onboarding; conflicts follow the identity recovery rules above.
- Adapt invitation outbox/provisioning behavior so normal registration is not dependent on pre-created invited accounts and retries do not create duplicate local or provider identities.
- An invitation recipient who self-registers also receives their own creation allowance; shared buildings do not consume it.
- Existing administrator account-invitation and disable/enable workflows remain supported, but an administrative invitation is no longer a prerequisite for self-registration.

## Optional map consent

- Present a short, keyboard-accessible first-login onboarding choice to new users and existing users without a current decision, before any third-party map request.
- Explain that imagery requests reveal the user's IP address and approximate viewed area to the tile provider, and may reveal browser metadata, referrer and request time. Link the configured provider's privacy information and attribution. Do not claim an existing generic/custom provider privacy policy if none is configured.
- Offer **Allow map imagery** and **Continue without maps**, with neither preselected. Choosing the latter completes onboarding normally.
- Persist a per-account decision (`allowed` or `declined`), consent disclosure version, provider-configuration version and decision time in Accounts. Absence of a current matching decision means imagery is not permitted.
- Bind consent to the configured tile provider and disclosure; a relevant provider/disclosure change requires a new opt-in. Never reuse permission from another account.
- Load consent before mounting the imagery renderer. Until permission is confirmed, do not request tiles, provider assets, preconnect/prefetch the provider, or load external imagery through another path. Same-origin map configuration lookup is permitted.
- Provide a visible **Map privacy settings** action to enable or disable imagery later. Keep provider attribution visible whenever imagery is shown.
- A consent save/load failure shows an explicit retryable error and leaves imagery disabled; the searchable building list, creation and invitation actions remain available.
- Withdrawal stops subsequent imagery requests and destroys the renderer in the current page; it cannot undo requests already sent. Recheck on focus/session recovery and propagate changes between same-origin tabs. Other devices apply withdrawal on their next consent recheck; do not promise instantaneous remote revocation.
- After sign-out or an account switch, suspend imagery and discard the prior account's cached authorization before showing another account.
- Do not collect geolocation permission; buildings continue using manually supplied optional coordinates.

## API and persistence changes

| Area | Proposed change |
|---|---|
| Accounts sync | Extend existing `POST /api/accounts/sync` for verified self-registration and resumable trusted provisioning; distinguish verification required, identity conflict, disabled account and provider failure. |
| Accounts consent | Add authenticated `GET`/`PUT /api/accounts/me/map-consent` with explicit current decision/version data, request validation and existing BFF CSRF/session-binding protections. Unknown/stale versions cannot grant imagery access. |
| Building Control | Add the creation-allowance endpoint and transactionally enforce creator allowance in the existing building-create path. |
| Auth0 setup | Enable supported database-connection self-sign-up and email verification; configure trusted creator role assignment and required least-privilege Management API scopes. |
| Gateway and shell | Registration entry, verification/recovery states, onboarding, authoritative allowance display and consent-aware renderer lifecycle. |
| Persistence | Versioned Accounts migration for provisioning progress and consent; targeted Control index/migration if required by the creator-count query. |

All new persistent application-owned tables require UUIDv7 keys, appropriate uniqueness/foreign-key constraints, `created_at` and `updated_at` as non-null `timestamptz` with `clock_timestamp()` defaults, and the existing update-trigger pattern. Keep Accounts data in Accounts and creator counts in Control; do not duplicate building counts into account records. Preserve all existing rows and update affected schema ERDs with implementation migrations.

## Capacity and deployment

- **Do not reinterpret `BuildingControl:MaxBuildings` as 10 per user or remove runtime resource bounds.** The per-user allowance and operational deployment cap are separate checks.
- Keep `BuildingControl:MaxBuildings`, `Telemetry:MaxBuildings` and `BUILDING_LIMIT` consistent as explicit positive deployment-wide capacity settings. Raise the deployment capacity for multi-user rollout instead of leaving the current shared 10-building default as the effective product limit.
- Ten buildings per user is a maximum allowance, not a promise of unlimited deployment capacity. A deployment supporting N fully allocated users needs capacity for at least 10N buildings plus any unattributed legacy buildings.
- Capacity exhaustion retains `409` with `urn:devices:problem:building-limit-reached`; tell the user that system capacity is reached, not that they have used their personal allowance.
- Size leases, PostgreSQL connection capacity, simulator memory, MQTT queues and Instrumentation discovery/polling for the configured total before rollout. Retain the current fail-closed startup and lease protections.
- A numerical production capacity is not selected by this specification; it must be validated for the target deployment. Multi-replica sharding, lazy runtimes and production hosting changes are out of scope.
- Require Auth0 registration abuse protections and bounded application creation/provisioning rates before exposure beyond the current loopback development environment. A per-account allowance alone cannot prevent an attacker creating multiple accounts.
- Public-registration release requires documented, enforced positive budgets and time windows for Auth0 registration, account provisioning per trusted client IP and per authenticated issuer/subject, and building creation per authenticated local account. Also enforce deployment-wide provisioning and creation admission budgets so rotating identities or IP addresses cannot bypass aggregate protection.
- Document maximum concurrent provider calls, queued provisioning work, retry attempts and overall retry deadline. Apply admission checks before new provider writes or persistent mutations; retryable failures must not trigger unbounded background work. Preserve partial provisioning for a later admitted retry.
- Trust forwarded client addresses only from explicitly configured ingress proxies, stripping or rejecting untrusted forwarding headers. Do not let a client choose its rate-limit partition; identity and local-account partitions come from validated authentication.
- Application throttling returns `429` and `Retry-After`, distinguished from allowance/capacity `409` responses and provider-unavailable errors. Show when a user may explicitly retry without automatically replaying registration or building creation.
- Numerical abuse-control budgets must be selected, capacity-tested and recorded for the target deployment before public registration is enabled. Missing/invalid required values or unavailable enforcement block public rollout; Auth0 controls, ingress configuration and application enforcement must all be verified, not merely listed in a checklist.

## Delivery sequence

1. Define versioned migrations, onboarding/consent response shapes and explicit failure types; add focused tests for the changed contracts.
2. Implement resumable account provisioning, trusted creator-role assignment, token verification and existing-account compatibility.
3. Implement the creator count/transactional allowance and separate capacity feedback; update deployment capacity guidance.
4. Adapt invitation provisioning for self-registration while preserving explicit invitation acceptance.
5. Implement registration/verification UX, first-login consent, account settings and consent-gated map loading.
6. Update current account/dashboard/development/UX documentation when executable behavior is delivered; do not describe this proposal as implemented beforehand.
7. Run applicable validation and independent code, security and UX reviews; resolve actionable findings before PR merge and real Auth0 rollout.

## Validation and acceptance

- A verified new Auth0 user obtains exactly one local account, a correct trusted account claim and `buildings:create`; an existing Auth0-only user can finish onboarding on a later sign-in.
- Unverified, malformed, machine, conflicting and disabled identities cannot bypass onboarding or acquire application access. Concurrent callbacks, failed Auth0 writes, retries and intentionally revoked permissions follow the specified safeguards.
- Two independent users can each create 10 buildings when deployment capacity permits. Each user's eleventh attempt fails without any persisted creation side effects.
- Concurrent attempts at 9 created buildings never exceed 10. Shared buildings, ownership invitations, demotion and leaving do not change creator counts.
- Existing over-limit users retain their buildings and authorized access but cannot create more. Unknown-creator legacy rows are retained without invented attribution.
- Personal allowance and global capacity exhaustion have distinct API and UI outcomes; startup, runtime leases, queues and telemetry remain bounded at the raised deployment cap.
- New and existing invitation recipients complete registration without duplicate accounts, then explicitly accept only their own valid building invitations. Unauthorized cross-building access remains denied.
- Verify conflict and disabled-account recovery instructions without leaking another account's identity details. An inviter can share the public app URL and explain the verified-email requirement; a new recipient can discover and explicitly accept their pending invitation without a notification email.
- For each configured abuse-control budget N, verify admitted requests up to N and throttling at N+1 within its window, using a deterministic clock. Verify aggregate admission across multiple IPs/identities, spoofed forwarding headers, concurrent attempts, bounded provider retries and queue saturation. Denied attempts must not add new accounts/buildings or exceed admitted provider operations; partial provisioning remains safely resumable.
- No third-party imagery request occurs before current consent, after refusal or after withdrawal has been observed. Consent failures, provider changes, account switching and cross-tab withdrawal are tested at the network-request boundary.
- Verify desktop and 320px-wide mobile onboarding/settings, keyboard navigation, focus, labels, non-color state messages and errors. Consent never becomes a mandatory account or building-access gate.
- Use isolated PostgreSQL tests and the local test OIDC issuer for deterministic automated tests. Separately verify real Auth0 registration, verification, role issuance, refresh/MFA and invitations using approved test accounts.
- At implementation completion, run `dotnet build Devices.slnx`, then `dotnet test Devices.slnx --no-build --no-restore`, plus `npm run lint`, `npm run build` and the applicable frontend tests. Record exact results and review outcomes; full PR CI remains required.
- For this documentation-only specification, check local links and diagram syntax/rendering where tooling is available; application builds and live account/database mutations are not required.

## Related documentation

- [Accounts and sign-in](accounts-and-sign-in-spec.md)
- [Multi-building and dashboard](multi-building-dashboard-spec.md)
- [Development environment](../technical/development-environment.md)
- [Shell and account UX](../ux/shell/ux.md)
- [Building dashboard UX](../ux/building-dashboard/ux.md)
- [Shared design language](../ux/design-language.md)

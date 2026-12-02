# OpenAPI and gateway documentation

**Status: proposed; not implemented.** Accounts already generates an OpenAPI document in Development. This proposal adds documents for the other APIs and a development-only gateway interface; it does not change application behavior until implemented.

## Table of contents

- [Goals and scope](#goals-and-scope)
- [Current baseline](#current-baseline)
- [API documents](#api-documents)
- [Gateway documentation](#gateway-documentation)
- [Endpoint metadata and contributor guidance](#endpoint-metadata-and-contributor-guidance)
- [Delivery and validation](#delivery-and-validation)
- [Related documentation](#related-documentation)

## Goals and scope

- Generate an OpenAPI document from each API's endpoint definitions and metadata, rather than maintaining a separate handwritten specification.
- Provide one gateway-hosted Swagger UI for exploring the three browser-facing API documents and making authenticated requests.
- Make gateway-visible paths, request and response schemas, and security requirements accurate enough for documentation, contract checks and potential client generation.
- Keep routing, authorization and access to internal endpoints independent of the documentation. Do not generate YARP configuration from OpenAPI.
- Do not add a production documentation endpoint, public API, separate gateway API document, or committed generated JSON in this phase.

## Current baseline

- [Accounts](../../src/accounts/api/Program.cs) registers OpenAPI and maps its default `/openapi/v1.json` endpoint only in Development. Some Accounts endpoints already include names, summaries and response metadata. There is no Swagger UI in the gateway.
- [Building Control](../../src/building-control/api/Program.cs) and [Instrumentation](../../src/instrumentation/api/Program.cs) do not currently register OpenAPI.
- The [gateway's YARP configuration](../../src/gateway/appsettings.json) forwards `/api/accounts/*` unchanged and rewrites `/api/building-control/*` and `/api/instrumentation/*` to the corresponding service's `/api/*` paths. It does not route the Accounts OpenAPI endpoint.
- The gateway authenticates browser sessions, forwards access tokens server-side, checks account status for `/api` requests, and applies CSRF and session-binding checks. APIs independently enforce their own permissions and building access.

## API documents

Each API generates a versioned OpenAPI document in Development. The API code and its endpoint metadata are the source of truth; no generated JSON file is checked in. Preserve the existing Accounts document and add equivalent generation for Building Control and Instrumentation.

Produce a distinct browser-facing document per API. Include only operations actually accessible through the corresponding gateway route. Exclude health endpoints, `/internal/*` and machine-only operations from those documents; include any mixed-use operation only when the browser is genuinely allowed to use it, and describe its browser requirements. Existing service-internal documentation must not be made gateway-accessible as a side effect. Review each endpoint rather than assuming every `/api/*` operation is browser-facing.

The gateway-facing documents must describe the paths callers actually use:

| API | Service path example | Gateway path example |
|---|---|---|
| Accounts | `/api/accounts/me` | `/api/accounts/me` |
| Building Control | `/api/buildings` | `/api/building-control/buildings` |
| Instrumentation | `/api/buildings/{buildingId}/telemetry` | `/api/instrumentation/buildings/{buildingId}/telemetry` |

Use an explicit browser-document filter and path transformation or equivalent generated document configuration. Do not depend on upstream service hostnames, reverse-proxy container addresses, or a request-supplied host in published server URLs. A gateway document must use same-origin URLs and contain no internal routes or internal addresses. Schema references, operation IDs and path parameter definitions must remain valid after transformation; do not merge the three documents into one.

The documents describe browser cookie-session authentication and endpoint-specific permissions, roles and MFA where applicable. Describe gateway CSRF and expected-session requirements as well as API responses; do not claim that a browser supplies the backend bearer token. Service-to-service authentication and internal endpoints are outside this browser-document scope.

## Gateway documentation

In Development only, serve a locally bundled Swagger UI at `/api-docs` and expose the three filtered documents through explicit authenticated, same-origin gateway routes under `/api/docs/`. Choose stable document URLs during implementation and document them in the development guide. These routes must not overlap the existing API catch-all routes or open a general proxy to arbitrary upstream URLs. All other environments return not found for the UI, its assets and document routes, regardless of authentication.

Use the gateway's existing ingress, session and authorization protections for the UI, assets and documents. Do not place the UI assets where the existing pre-authentication static-file pipeline can serve them: serve them through the same Development-gated, authenticated and active-account-checked boundary as the UI. Do not rely on the current `/api`-only account-status check to protect `/api-docs`.

For these documentation routes, verify current account status against Accounts before granting access; a cached positive status alone cannot authorize a request when Accounts is unavailable. Fail closed on verification failure, including when a previously active account is cached. This stronger documentation-route check must not change existing application API cache behavior. The services' OpenAPI endpoints must also remain unavailable outside Development, and development services must remain on the existing private network rather than acquiring new public ports.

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
  Browser("Signed-in developer browser") -->|same-origin docs and requests| Gateway("Development gateway<br/>session and account checks")
  Gateway -->|filtered browser document| Accounts("Accounts API")
  Gateway -->|filtered and rewritten browser document| Control("Building Control API")
  Gateway -->|filtered and rewritten browser document| Instrumentation("Instrumentation API")
  Gateway -->|existing authorized API routes| Accounts
  Gateway -->|existing authorized API routes| Control
  Gateway -->|existing authorized API routes| Instrumentation
  classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
```

### Explorer behavior

- Offer a programmatically named API selector and show endpoint summaries, parameters, request bodies, responses and security requirements. Indicate loading and unavailable-document states with an announced status and retry; one unavailable API must not hide the others. Provide semantic controls, visible keyboard focus and appropriate focus handling for errors and recovery, including on narrow or zoomed screens. Follow the [shared contrast and non-color status targets](../ux/design-language.md#color-and-contrast).
- **Try it out** sends only same-origin requests to documented gateway paths. The browser sends the existing HttpOnly session cookie; the UI must not prompt for, display, store or log its value or persist authorization state. It never exposes, requests, stores or logs backend bearer tokens or the ingress credential.
- Before protected requests, bootstrap the authenticated account and expected-session context using the existing gateway endpoint. Supply `X-Expected-Session` and, for unsafe methods, `X-CSRF: 1`; do not silently replace the expected session or automatically retry a mutation after a session change. Pause requests on expiry or mismatch, refresh the session context after reauthentication, and show the signed-in account. If the account changed, clearly identify the change and invalidate the pending request; in every case require the developer to review and submit again.
- Clearly warn that mutations affect real development data. Respect existing permission, building access and MFA checks; document and display denied, expired-session and unavailable-account responses rather than bypassing them. Do not send examples automatically.
- Bundle UI assets locally; avoid third-party runtime requests and do not weaken the existing content security policy to make the UI work. Check dependency compatibility and security as part of implementation.

## Endpoint metadata and contributor guidance

For browser-facing endpoints, ensure operation IDs are unique within each document; add concise summaries, useful descriptions, tags, parameter and request schemas, and accurate success and error responses. Document authorization, relevant building roles and MFA without implying that metadata enforces them. Prefer existing typed results and metadata helpers; account for validation and middleware responses that cannot be inferred. Match actual serialization, optional fields and validation instead of inventing contracts.

For example, the existing Accounts endpoint uses `WithName`, `WithSummary`, `Produces<AccountProfileResponse>` and `ProducesProblem` to describe its operation. Its generated browser document should expose `GET /api/accounts/me` and the real response schemas; exact JSON is determined by the generator.

When implementing this proposal, add a concise rule to [AGENTS.md](../../AGENTS.md): when adding or changing an endpoint, maintain its applicable OpenAPI metadata and verify the generated document, including the gateway-facing path and security requirements. Keep this instruction aligned with actual coverage and intentional exclusions. Do not require contributors to hand-edit generated JSON.

## Delivery and validation

1. Inventory browser-facing operations and their actual gateway mappings, including endpoints registered outside `Program.cs`. Identify machine-only and other excluded operations.
2. Add and verify each service's generated browser document and its endpoint metadata. Preserve Accounts' existing development document behavior without exposing internal operations through the gateway.
3. Add the development-only gateway document routes and Swagger UI, then integrate same-origin session and CSRF behavior. Preserve all existing proxy routes and security checks.
4. Update contributor instructions and the development and API guides with actual URLs, environment restrictions, supported authentication, and limitations.

Acceptance requires focused tests that:

- Parse all three documents and verify representative paths, parameters, schemas, operation IDs, responses and security requirements. Assert that internal, health and machine-only endpoints are absent and that every included path resolves through the intended gateway route.
- Exercise rewritten paths, including Accounts unchanged and representative Building Control and Instrumentation routes; check for internal hostnames and invalid schema references.
- Verify that the UI, assets and document routes are unavailable outside Development; unauthenticated, disabled-account and account-service-unavailable requests fail closed, including after warming an active-account cache. Confirm assets cannot be served by the default static-file pipeline and there is no new externally exposed service port or arbitrary proxy destination.
- Exercise authenticated same-origin requests through the UI integration, including CSRF, matching and stale session contexts, expired sessions, account changes, MFA/permission denials, and explicit review and retry after session change. Confirm no mutation is automatically retried, no cookie entry or persisted authorization state is offered, and no bearer token reaches the browser.
- Verify desktop, narrow and zoomed layouts; keyboard access, accessible names, visible focus, screen-reader announcements and recovery focus; contrast of rendered text, controls and applicable focus, disabled and error states; non-color status cues; unavailable-document feedback and recovery; and that no external UI assets are fetched.
- Follow the repository's applicable solution build, test, code, UX and security review requirements for the implementation; document exact commands and results.

This specification alone requires documentation link and diagram checks, not an application build.

## Related documentation

- [Project plan](plan.md)
- [Accounts and sign-in specification](accounts-and-sign-in-spec.md)
- [Development environment guide](../technical/development-environment.md)
- [Building Control guide](../technical/building-control.md)
- [Lighting Instrumentation guide](../technical/building-instrumentation.md)

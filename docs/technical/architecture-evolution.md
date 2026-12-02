# Architectural evolution

The project began with two focused lighting applications and evolved into separate APIs behind an authenticated gateway, with a shared multi-building frontend. This guide explains the main architectural decisions and their trade-offs; the [design evolution](../ux/design-evolution.md) covers the visual journey.

The stages are selected engineering milestones, not a complete release timeline. Diagrams summarize boundaries rather than every request, startup dependency or security check.

## Contents

- [Reading the stages](#reading-the-stages)
- [1. Two applications and SQLite](#1-two-applications-and-sqlite)
- [2. PostgreSQL and a fuller local environment](#2-postgresql-and-a-fuller-local-environment)
- [3. Accounts, authentication and API boundaries](#3-accounts-authentication-and-api-boundaries)
- [4. Shared SPA and multi-building ownership](#4-shared-spa-and-multi-building-ownership)
- [Local orchestration and proposed cloud deployments](#local-orchestration-and-proposed-cloud-deployments)
- [Evidence and further reading](#evidence-and-further-reading)

## Reading the stages

- **Historical:** an earlier implemented arrangement, not current setup or security guidance. Its ports, access restrictions and storage must not be copied into a new deployment.
- **Implemented:** a boundary or capability present in the repository. This does not establish production readiness or successful deployment in every environment.
- **Proposed:** a possible future direction, not delivered infrastructure.

The historical diagrams below are reconstructions from versioned documentation, not verbatim archived diagrams. Use the current [development guide](development-environment.md) for operating instructions and the linked specifications for outstanding validation.

## 1. Two applications and SQLite

**Status: historical.** Building Control and Lighting Instrumentation were already separate applications, not a single monolith. Each combined its website and HTTP API. Building designs and telemetry used separate SQLite stores; simulated controller state lived in memory.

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
flowchart TB
  Browser("Local browser<br/>Two origins") -->|":5080"| Control("Building Control<br/>Website and API")
  Browser -->|":5081"| Instrumentation("Lighting Instrumentation<br/>Website and API")
  Control --> Designs("SQLite<br/>Building designs")
  Instrumentation --> Telemetry("SQLite<br/>Telemetry and events")
  Instrumentation -.->|"HTTP snapshot polling"| Control
  Control -.->|"State publication"| Broker("Optional external<br/>MQTT broker")
  Broker -.->|"Telemetry subscription"| Instrumentation
  classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
```

- **Why this starting point worked:** a small local setup made it easy to explore simulation, a Three.js building view, editing and telemetry without an identity platform or shared database server.
- **Trade-offs:** website and API delivery were coupled; local access restrictions were not user authentication. The earlier Compose setup disabled simulator HTTP mutations, so it was not equivalent to direct-loopback Development editing.

HTTP polling kept Instrumentation useful without a broker. The [earlier domain communication diagram](../assets/diagrams/plan-architecture.svg) preserves that focused state/telemetry view; it is not a complete account-aware deployment diagram.

Evidence: [pre-PostgreSQL README](https://github.com/wmorgan69/light-controller-simulator/blob/20f796c25402c78e7f6be8eaadffc33909abda8b/README.md) and the [documented original baseline](../plans/development-environment-spec.md#original-baseline).

## 2. PostgreSQL and a fuller local environment

**Status: historical milestone; PostgreSQL and the included broker remain implemented.** The next step replaced SQLite with PostgreSQL and made NGINX and an authenticated MQTT broker part of the local Compose environment. At this stage the two browser ports remained; that is no longer the current ingress arrangement.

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
flowchart TB
  Browser("Local browser") -->|":5080 and :5081"| Ingress("NGINX<br/>Loopback ingress")
  Ingress --> Control("Building Control<br/>Website and API")
  Ingress --> Instrumentation("Lighting Instrumentation<br/>Website and API")
  Control -->|"Control identity"| Database("PostgreSQL<br/>control and telemetry schemas")
  Instrumentation -->|"Telemetry identity"| Database
  Instrumentation -.->|"HTTP snapshots"| Control
  Control -->|"State"| Broker("Included MQTT broker<br/>Credentials and topic ACLs")
  Broker -->|"Telemetry"| Instrumentation
  classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
```

- **Why it changed:** exercise database ownership, startup dependencies, persistent volumes and messaging in a repeatable, more deployment-like local environment.
- **Trade-offs:** more infrastructure and credential management; separate schemas and roles provide logical ownership, not independent database availability. A shared PostgreSQL server remains a shared operational dependency.

This was a storage replacement, **not an automated import of existing SQLite data**. Moving designs and telemetry into PostgreSQL did not make in-memory simulation durable or enable multiple active Control owners. HTTP snapshots remained alongside MQTT; the current Compose stack enables MQTT with TLS and topic ACLs.

Evidence: the [PostgreSQL milestone README](https://github.com/wmorgan69/light-controller-simulator/blob/3399c48393106e073bc5d67abb3d20bc8b976a57/README.md) and [environment specification](../plans/development-environment-spec.md). Its original NGINX/two-port proposal was later superseded by the accounts design.

## 3. Accounts, authentication and API boundaries

**Status: implemented boundary, introduced by the accounts/service-split work.** Auth0 became the credential and MFA provider. A new Accounts API owns local profiles, provider links, account status and account administration. The gateway became the browser's backend-for-frontend (BFF), and the domain APIs became separate services.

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
flowchart TB
  Browser("Browser<br/>One application origin") -->|"Session cookie via NGINX"| Gateway("Gateway BFF<br/>OIDC and server-side sessions")
  Gateway <-->|"OIDC / PKCE"| Auth0("Auth0<br/>Credentials and MFA")
  Gateway -->|"Server-held access token"| Accounts("Accounts API")
  Gateway -->|"Server-held access token"| Control("Building Control API")
  Gateway -->|"Server-held access token"| Instrumentation("Instrumentation API")
  Accounts -->|"Provider administration"| Auth0
  classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
```

Browser redirects also visit Auth0; the diagram does not expand the authorization-code round trip. Tokens stay server-side, not in browser JavaScript. APIs independently validate access-token JWTs and endpoint policies; explicit health and Development metadata endpoints are exceptions, not public application-data APIs. Internal provisioning, revocation and polling use restricted machine identities, omitted above.

- **Why it changed:** support real user identities, account administration and consistent authorization without making each frontend implement its own token lifecycle.
- **Trade-offs:** provider configuration, server-side sessions, revocation, key persistence and service-to-service credentials become operational responsibilities. A gateway or successful sign-in does not replace API authorization.

Local identity is a UUID linked to a provider by **issuer and subject**, not an `auth0_subject` column. Accounts does not store user passwords. This preserves application identity across a future provider migration, but the Auth0 provisioning, claims and MFA integration are not automatically portable.

The browser now uses one origin on port `5080`; `5081` is retired. See the [accounts milestone](https://github.com/wmorgan69/light-controller-simulator/blob/19c996b3ab1eeaf872f8dfb37312e4d507aa5a49/README.md), [accounts specification](../plans/accounts-and-sign-in-spec.md) and current [Accounts and gateway guide](accounts-and-gateway.md).

## 4. Shared SPA and multi-building ownership

**Status: implemented; environment-specific validation remains documented in the specifications.** The shell provides shared account navigation and a membership-filtered building dashboard. Building Control and Instrumentation remain separately built frontends and APIs, while ordinary in-app navigation uses one SPA shell.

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
    clusterBkg: '#0F172A'
    clusterBorder: '#60A5FA'
    titleColor: '#F8FAFC'
---
flowchart TB
  subgraph Browser["Browser: one origin"]
    Shell("Shell<br/>Dashboard, navigation and account boundary")
    ControlUI("Building Control<br/>Frontend module")
    InstrumentationUI("Instrumentation<br/>Frontend module")
    Shell -->|"Mount active site"| ControlUI
    Shell -->|"Mount active site"| InstrumentationUI
  end
  Shell -->|"Same-origin API requests"| Gateway("Gateway BFF")
  ControlUI --> Gateway
  InstrumentationUI --> Gateway
  Gateway --> Accounts("Accounts API<br/>Local account lifecycle")
  Gateway --> Control("Building Control API<br/>Membership, designs and bounded runtimes")
  Gateway --> Instrumentation("Instrumentation API<br/>Building-scoped telemetry")
  classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
```

This is browser/API composition, not a complete network diagram. It retains the preceding authentication boundary. Asset delivery, storage, MQTT and provider calls are omitted; the [current Compose infrastructure diagram](../assets/diagrams/infrastructure-compose.svg) shows deployed services.

- **Why it changed:** move from a fixed demonstration building to users working across shared buildings, with a consistent selected-building context, dashboard/map and navigation.
- **Trade-offs:** navigation, module lifecycle, account replacement and unsaved-work recovery must be coordinated. The modules are trusted same-origin code, not security sandboxes. Separate frontend builds are **not independent release deployments**: the gateway image packages the shell and both asset sets together.

Building membership belongs to Building Control, with viewer, operator, editor and owner roles. Global account administration does not grant building membership. The APIs remain authoritative; a selected building ID or hidden UI control is not authorization. Authorized editor reads and local drafts do not require MFA; protected saves and owner mutations retain server-side MFA enforcement.

| Owner | Current persistence responsibility |
|---|---|
| Building Control | `control`: buildings, membership, invitations, saved designs and control audit |
| Instrumentation | `telemetry`: building-scoped observations and events |
| Accounts | `accounts`: profiles, issuer/subject links, status, audit and revocation work |
| Gateway | `gateway`: encrypted tickets and browser/sign-in state; Data Protection keys have separate persistent storage |

Simulation remains in memory. The default Control and Instrumentation building limits are both **10**. Control holds one session-bound PostgreSQL advisory lease per building and runs as one owner for the catalog; Instrumentation runs one ingestor. Each lease consumes a dedicated unpooled connection. These are bounded, fail-stop processes, **not an active-active or high-availability design**. More replicas or a transaction-pooling proxy cannot simply be added without an ownership/ingestion redesign and validated session-affine lease routing.

See the [multi-building specification](../plans/multi-building-dashboard-spec.md), [SPA specification](../plans/microsite-spa-spec.md) and [SPA technical guide](spa-shell.md) for current contracts and validation gaps. Multi-building access and SPA composition are related developments, not a claim that they shipped as one release.

## Local orchestration and proposed cloud deployments

The deployment story also evolved, but the options have different maturity:

| Direction | Status and purpose | Boundary or remaining work |
|---|---|---|
| [Docker Compose](development-environment.md) | Implemented local development stack with PostgreSQL, TLS MQTT, NGINX, gateway and three APIs | Loopback browser ingress; local credentials and internal HTTP are not a production security posture |
| [Kiri/Kubernetes](../../deploy/kubernetes/README.md) | Optional isolated local manifests and deployment tooling; platform checks exercised | Separate namespace, data and credentials; complete authenticated application deployment, MFA and recovery remain unverified |
| [AWS and Azure](../infrastructure/production-iot-architecture.md) | Production proposals, not deployed cloud infrastructure | Physical-device onboarding, durable runtime ownership, coordinated ingestion, safe scaling, operations and recovery need further work |
| [Amazon Cognito option](../infrastructure/production-iot-architecture.md#identity-options-auth0-or-amazon-cognito) | Optional AWS identity-provider migration proposal; Auth0 remains the implemented baseline | Requires token/claim, provisioning, MFA, machine-identity and identity-relinking work, not only a configuration change |

Kubernetes is another way to exercise deployment boundaries locally; it does not make the application horizontally scalable. Devices are still simulated, and the cloud proposals do not establish physical-device integration.

## Evidence and further reading

Historical snapshot links are evidence, not current runbooks. The diagrams deliberately leave out implementation details that are owned by the current guides and source.

- [Project plan](../plans/plan.md): original domain goal, delivery phases and later service/access decisions.
- [Development environment specification](../plans/development-environment-spec.md): original baseline and superseded proposals; [current environment guide](development-environment.md): actual setup and limitations.
- [Accounts and gateway](accounts-and-gateway.md): identity, sessions, API security and operational limits.
- [SPA shell and microsites](spa-shell.md): build/hosting boundaries, module lifecycle and navigation.
- [Building Control](building-control.md) and [Instrumentation](building-instrumentation.md): current runtime and telemetry details.
- [Design evolution](../ux/design-evolution.md): historical screenshots, concepts and current UI captures.
- [Contributor workflow](../contributing/contributor-guide.md#bounded-agent-workflow): specifications, implementation, automated validation, independent reviews and corrective iterations.

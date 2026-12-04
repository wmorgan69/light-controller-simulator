# Building Control

A multi-user, multi-building control application built with .NET and React. Auth0 sign-in opens a searchable building dashboard with an interactive map, giving each user access to their buildings' 3D lighting controls, floor-plan editor and live instrumentation. Owners can share buildings through invitations and manage viewer, operator, editor and owner roles, with access enforced by the APIs.

The local Docker Compose stack includes PostgreSQL and a TLS-secured Mosquitto MQTT broker, with MQTT enabled for Building Control and Instrumentation. A fresh installation starts with no buildings; authorized users can create a blank building and open its editor to design the layout. The deployment supports up to 10 buildings by default. Devices are currently simulated; physical IoT integration is not implemented.

## Purpose and evolution

This project is a practical exploration of evolving software through AI-assisted, agent-driven development. Building lighting provides a working domain for demonstrating architectural decisions, infrastructure, testing and independent review, not just isolated code examples.

Starting with a building-lighting simulator, the project has evolved to demonstrate:

- **Specifications and UX/UI design:** evolving requirements through written specifications, user journeys, interface concepts and architecture diagrams, then refining implementation through testing, independent reviews and feedback.
- **Service boundaries:** separate Accounts, Building Control and Instrumentation APIs behind a gateway/BFF.
- **Microsites:** a shared application shell with separately built frontends.
- **Authentication and authorization:** Auth0, OIDC, JWT-protected APIs, MFA and per-building access.
- **Persistence evolution:** replacing SQLite-backed storage with PostgreSQL and separately owned schemas, not an automated import of existing SQLite data.
- **Local infrastructure:** Docker Compose and an isolated Kubernetes/Kiri deployment option.
- **Agent workflows:** planning, implementation, automated validation, independent reviews, corrective iterations and human oversight.

Explore the [design evolution](docs/ux/design-evolution.md) and [architectural evolution](docs/technical/architecture-evolution.md) through historical evidence, design decisions and current implementation.

The emphasis is on understanding the engineering journey and its trade-offs. Devices remain simulated, and local deployment options are not production reference architectures. Verification of a complete authenticated Kubernetes application deployment remains outstanding; see [local deployment infrastructure](#local-deployment-infrastructure).

## Overview

Current functionality includes:

- **Authentication and accounts:** invite-only Auth0 sign-in through a YARP backend-for-frontend, server-side sessions, administrator account management and JWT-protected APIs.
- **Multi-building dashboard and map:** a searchable, membership-filtered building list, authorized building creation, optional latitude/longitude, map-based location picking, floor-aware markers and direct navigation to instrumentation. Imagery requires explicit consent; MapTiler Road/Satellite layers are available when configured. Building rows show current telemetry status, faulted-controller counts and separate offline counts, with waiting and access/unavailability states rather than assumed health.
- **Sharing and access control:** users can belong to multiple buildings with a different viewer, operator, editor or owner role in each. Owners invite users, change roles and remove access through Users & access. Application invitations and building invitations have separate scopes; global administration does not grant building membership.
- **Interactive lighting control:** a Three.js building view with floor selection, room controls, occupancy and sensor-fault scenarios, and simulated controller, sensor and light state.
- **Building design:** blank and default starting layouts, floor-plan tools, drag-to-move and room resizing, undo/redo, and saving and activating designs. Editors and owners can prepare drafts before MFA; protected saves require server-verified MFA and an explicit save.
- **Side-by-side workspace:** on wide desktop screens, open Building Control and Lighting Instrumentation together in split view; the layout closes when the viewport narrows or the editor opens.
- **Live instrumentation:** controller health, occupancy, lighting activity, faults and events for the selected building, with stale/offline status and persisted history. A building-scoped traffic monitor shows a rolling 60-second view of MQTT messages and HTTP snapshot polls, fault observations, incomplete-history indicators, filters and pause/resume. Traffic observations are bounded in-memory operational data, not persisted history, device pings or a packet capture.
- **MQTT-enabled local environment:** the Docker Compose stack runs Mosquitto with TLS, per-application credentials and topic access controls. Building Control publishes state and acknowledgements and handles commands; Instrumentation subscribes to telemetry. Retained state and reconnect handling are implemented.
- **HTTP snapshots and recovery:** authenticated service-to-service snapshot polling runs alongside MQTT and provides fallback telemetry when the broker is unavailable.
- **Application architecture:** a React, TypeScript, Material UI and Vite shell with separately built Building Control and Instrumentation frontends, separate APIs, and PostgreSQL persistence for accounts, sessions, building designs, simulator state and telemetry.

## Screenshots and demo

Select an image to view it at full size. These captures use real services and simulated devices in an isolated test stack with a synthetic administrator, not live Auth0 password entry or MFA. The dashboard uses MapTiler imagery for illustrative Carrigaline, Cork locations, with the required provider and data attribution.

<table width="100%">
  <tr>
    <th width="50%" scope="col">Landing and sign-in</th>
    <th width="50%" scope="col">Building dashboard and map</th>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/assets/screenshots/landing-page.png"><img src="docs/assets/screenshots/landing-page.png" width="640" alt="Signed-out landing page with Sign in and building systems overview"></a>
    </td>
    <td width="50%" valign="top">
      <a href="docs/assets/screenshots/building-dashboard.png"><img src="docs/assets/screenshots/building-dashboard.png" width="640" alt="Signed-in dashboard with two listed buildings, the selected four-floor marker on MapTiler imagery, and building actions"></a>
    </td>
  </tr>
  <tr>
    <th scope="col">Building Control</th>
    <th scope="col">Users &amp; access</th>
  </tr>
  <tr>
    <td valign="top">
      <a href="docs/assets/screenshots/building-control.png"><img src="docs/assets/screenshots/building-control.png" width="640" alt="Four-floor Building Control overview with no occupied rooms"></a>
    </td>
    <td valign="top">
      <a href="docs/assets/screenshots/people-access-invitations.png"><img src="docs/assets/screenshots/people-access-invitations.png" width="640" alt="Users and access page showing building invitations and invitation roles"></a>
    </td>
  </tr>
  <tr>
    <th scope="col">Lighting Instrumen<wbr>tation</th>
    <th scope="col">Split view</th>
  </tr>
  <tr>
    <td valign="top">
      <a href="docs/assets/screenshots/lighting-instrumentation.png"><img src="docs/assets/screenshots/lighting-instrumentation.png" width="640" alt="Lighting Instrumentation with four controllers, six lights on, one occupied room and no active faults"></a>
    </td>
    <td valign="top">
      <a href="docs/assets/screenshots/split-view.png"><img src="docs/assets/screenshots/split-view.png" width="640" alt="Building Control and Lighting Instrumentation displayed side by side"></a>
    </td>
  </tr>
</table>

Current workspace captures also show the [current editor desktop](docs/ux/building-control/editor/current-desktop.png) and [mobile](docs/ux/building-control/editor/current-mobile.png) views. The earlier [editor room-resize screenshot](docs/ux/building-control/editor/history/resize-capture-03-12-2026.png) is historical. Split view requires a viewport at least `1200px` wide; it closes below that width and when the editor opens. The [UX references](docs/ux/README.md) distinguish current implementation captures from earlier design concepts and historical screenshots.

[Watch the demos](https://wmorgan69.github.io/light-controller-simulator/demo.html) in focused chapters: test-OIDC sign-in and Map privacy, creating and activating a four-floor community building, then split-view presence; split-view presence and sensor faults with traffic pause/resume; and resizing a prepared warehouse room from 14 × 8 m to 16 × 10 m, undo/redo, saving/activation and 3D inspection. The one-room/one-light studio and warehouse draft are prepared before recording. The warehouse already has two offices and ten lights (eight warehouse lights and one per office); their construction, doors and walkways are not demonstrated.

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
  Browser("Local browser") -->|localhost:5080| Proxy("NGINX<br/>loopback ingress")
  Proxy --> Gateway("YARP gateway / BFF")
  Gateway -->|/ · /people · /users| Shell("Shell: sign-in, dashboard,<br/>map, People and users")
  Gateway -->|/building-control/| ControlSite("Building Control site")
  Gateway -->|/instrumentation/| InstrumentationSite("Instrumentation site")
  Gateway -->|/api/building-control/*| Control("Building Control API")
  Gateway -->|/api/instrumentation/*| Instrumentation("Instrumentation API")
  Instrumentation -->|M2M HTTP snapshot polling| Control
  Gateway <-->|OIDC| Auth0("Auth0 tenant")
  Gateway -->|/api/accounts/* and status checks| Accounts("Accounts API")
  Accounts -->|Management API| Auth0
  Gateway -->|encrypted sessions| Database[("PostgreSQL 18+ · devices<br/>control · telemetry · accounts · gateway")]
  Accounts -->|accounts_app| Database
  Control -->|control_app| Database
  Instrumentation -->|telemetry_app| Database
  Control <-->|TLS + control credentials| Broker("Mosquitto MQTT<br/>enabled in Compose · topic ACLs")
  Broker -->|TLS + telemetry credentials| Instrumentation
  classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
```

The three APIs and gateway share one PostgreSQL database with separate `control`, `telemetry`, `accounts` and `gateway` schemas and least-privilege runtime/initialization roles. Fresh current schemas include building-scoped state and durable version markers; startup verifies rather than upgrades or resets them. PostgreSQL UUIDv7 primary keys are distinct from stable protocol IDs. In local Compose, Instrumentation ingests authenticated MQTT telemetry and polls Building Control over HTTP using its own machine-to-machine credentials; HTTP polling remains available during MQTT outages. Database, broker state and gateway encryption keys use Compose volumes.

For a proposed production deployment connected to physical IoT devices, see the [production infrastructure proposal](docs/infrastructure/production-iot-architecture.md). It is not implemented. Invite-only accounts, Auth0 sign-in, account management, building roles, and JWT permission enforcement in Building Control and Instrumentation are implemented for the local Compose stack; production identity operations remain future work.

The applications currently use English localization resources. There is no language selector or automatic language switching.

## Applications

| Application | URL | Purpose |
|---|---|---|
| Shell | `http://localhost:5080/` | Landing/sign-in, building dashboard, Users & access, and administrator user management |
| Building Control | `http://localhost:5080/building-control/` | 3D building view, room controls, faults, scenarios, and simulated device state |
| Lighting Instrumentation | `http://localhost:5080/instrumentation/` | Controller health, occupancy, lighting activity, faults, and events |

Sign in through the shell at `http://localhost:5080/`. The dashboard can create buildings when the account has `buildings:create`, optionally set latitude/longitude, and select a building for either site. **Create building and open editor** creates a blank building and opens its editor; **Exit editor** returns to the dashboard with that building selected when launched with `returnTo=dashboard`. Map markers reflect the active floor count and open Lighting Instrumentation. Users & access is at `/people`: owners manage building memberships and invitations, and members can leave their buildings. Administrators manage application accounts at `/users`; application invitations can grant building creation, but do not grant access to existing buildings. Global account permissions are assigned in Auth0; owners manage per-building roles through Users & access. Editors and owners can prepare design drafts without an upfront MFA challenge; protected saves and owner actions still require server-verified MFA. The Auth0 tenant and initial-administrator setup are documented in the [development environment guide](docs/technical/development-environment.md#auth0-setup-and-first-administrator).

## Local deployment infrastructure

Both deployment options are local development environments, not production or
high-availability hosting. Select a diagram to view it at full size.

### Docker Compose

[![Docker Compose infrastructure with localhost port 5080, a private service network, NGINX, gateway, three APIs, PostgreSQL, TLS MQTT and separate database, broker and gateway-key volumes.](docs/assets/diagrams/infrastructure-compose.svg)](docs/assets/diagrams/infrastructure-compose.svg)

Compose remains the existing setup. Start it with
[`docker-dev-start.sh`](deploy/docker-dev-start.sh) after provisioning credentials
and MQTT certificates. Its base browser entry point is `http://localhost:5080/`.

### Kubernetes on Kiri

[![Kiri Kubernetes infrastructure with localhost port 5082 forwarded into namespace devices-local, single-replica workloads, private ClusterIP services, initialization Jobs, NetworkPolicies and isolated persistent volume claims.](docs/assets/diagrams/infrastructure-kubernetes.svg)](docs/assets/diagrams/infrastructure-kubernetes.svg)

The Kubernetes option uses a portable Kustomize base and a Kiri-specific overlay.
Its separate deployment entry point is
[`kubernetes-dev-start.sh`](deploy/kubernetes-dev-start.sh); configuration and
manifests remain under [`deploy/kubernetes/`](deploy/kubernetes/README.md).
The default browser URL is `http://localhost:5082/`, reached through an explicit
loopback port-forward. It uses separate credentials, PostgreSQL/MQTT data and
gateway keys, and does not replace or stop Compose.

The [Kubernetes configuration helper](deploy/kubernetes/init-secrets.sh) can
explicitly import allow-listed Auth0/settings fields using `--auth0-env-file`;
it never executes `.env` or reuses Compose's database, MQTT or ingress passwords.

Earlier Kiri platform checks for image import, DNS, storage persistence and
NetworkPolicy enforcement passed. Before the Auth0 egress-proxy change, the
deployment script completed with seven deployments ready and both schema Jobs
successful; the localhost landing page and login redirect were verified.
The current configuration adds an eighth deployment, the Auth0 proxy; its live
rollout and proxy-policy enforcement remain unverified. A complete authenticated
session, MFA and application recovery are **not yet verified**.
See the [infrastructure comparison](docs/technical/development-environment.md#infrastructure-diagrams)
and [Kubernetes operating guide](deploy/kubernetes/README.md) for setup and limitations.
The branch-specific [UAT guide](docs/uat/branch-uat.md) records the current acceptance walkthrough and evidence.

## Quick start

The local environment is configured as a Docker Compose project with PostgreSQL, MQTT, an Accounts API, an Auth0-backed YARP BFF, and an NGINX localhost proxy. Kiri is the intended Windows Compose interface, but Kiri/Windows behavior is still being validated; command examples use Docker Compose CLI. The [development environment guide](docs/technical/development-environment.md) covers credential setup, Auth0 tenant configuration, first-administrator bootstrap, release-build and live-development modes, port overrides, and recovery. This is a local development environment, not a production deployment.

From Linux or WSL at the repository root, provision credentials and start the release-build mode:

```bash
bash deploy/docker-dev-setup.sh
bash deploy/mqtt-tls-setup.sh
bash deploy/docker-dev-start.sh
```

If WSL only exposes the Windows CLI, use `docker.exe compose` with the same options from a repository path accessible to that CLI.

Open `http://localhost:5080/` and sign in with the bootstrapped Auth0 administrator, then choose a building and open Building Control or Lighting Instrumentation. All three sites and their APIs share one origin through the YARP gateway. Port `5081` is retired. There is no sign-in bypass. The setup script creates fresh local secrets and does not overwrite an existing `.env`; older credential files and database volumes are not automatically upgraded. See the [development environment guide](docs/technical/development-environment.md#local-access-and-limitations) for fresh-start and database safety guidance. The published port is loopback-only; do not expose it remotely. Use the same Compose options with `down` to stop containers without deleting data.

## Documentation

- [Documentation home](docs/README.md)
- [Git workflows and pull request checks](docs/technical/git-workflows.md)
- Plans
  - [Project plan](docs/plans/plan.md)
  - [Development environment specification](docs/plans/development-environment-spec.md)
  - [Kubernetes deployment specification](docs/plans/kubernetes-deployment-spec.md)
  - [Building editor specification](docs/plans/building-editor-spec.md)
  - [Accounts and sign-in specification](docs/plans/accounts-and-sign-in-spec.md)
  - [Multi-building dashboard specification](docs/plans/multi-building-dashboard-spec.md)
  - [Instrumentation traffic monitor specification](docs/plans/instrumentation-traffic-monitor-spec.md)
  - [SPA shell and microsite integration](docs/plans/microsite-spa-spec.md)
  - [Self-service sign-up, building allowance and map consent (proposed)](docs/plans/self-service-signup-spec.md)
  - [OpenAPI and gateway documentation (proposed)](docs/plans/openapi-gateway-spec.md)
  - [Scaling and availability plan (proposed)](docs/plans/scaling-plan.md)
- [Accounts and gateway](docs/technical/accounts-and-gateway.md)
- [SPA shell and microsites](docs/technical/spa-shell.md)
- [Building dashboard UX](docs/ux/building-dashboard/ux.md)
- [Building Control](docs/technical/building-control.md)
- [Simulated device connector](docs/technical/simulated-device-connector.md)
- [Building Instrumentation guide](docs/technical/building-instrumentation.md)
- [Development environment: setup and recovery](docs/technical/development-environment.md)
- [Production infrastructure proposal](docs/infrastructure/production-iot-architecture.md) - proposed AWS and Azure deployments, IoT integration and scaling

## Source layout

```text
Dockerfile                       Release-build, development, and proxy container stages
database/                        PostgreSQL control, telemetry, accounts and gateway schemas/ERDs
deploy/auth0/                    Auth0 development setup and Actions
deploy/docker/                   Compose stack, live-development overlay and local service setup
deploy/kubernetes/               Portable manifests, Kiri overlay and Kubernetes operating guide
deploy/kubernetes-dev-start.sh    Isolated local Kubernetes deployment entry point
deploy/docker-dev-setup.sh       Local development credential setup
deploy/mqtt-tls-setup.sh         Development-only MQTT certificates
deploy/docker-dev-start.sh       Build and start the local Compose stack
.dockerignore                    Container build exclusions
package.json                     Frontend scripts and pinned dependencies
package-lock.json                Reproducible npm dependency lock
tsconfig.json                    Strict TypeScript compiler settings
vite.config.js                   Three-site static asset bundler
src/
  accounts/api/                  Invite-only accounts, Auth0 administration and revocation
  building-control/
    api/                         Building Control API
    ui/                          Simulator and editor frontend and site assets
  instrumentation/
    api/                         Instrumentation API
    ui/                          Instrumentation frontend and site assets
  shell/ui/                      Shell dashboard and user-management frontend
  gateway/                       OIDC BFF, sessions, static hosting and API proxy
  shared/
    Devices.Contracts/           Shared device and telemetry contracts
    Devices.Connectors.Simulation/  Simulated device connector
    Devices.Security/            Shared JWT validation and permission policies
    frontend/                    Shared account state and signed-in header
tests/
  accounts/api/                  Accounts, migration and server-side session tests
  building-control/api/          Simulator and Building Control API tests
  building-control/ui/           Building Control browser and component tests
  instrumentation/api/           Instrumentation API and telemetry tests
  instrumentation/ui/            Instrumentation browser and component tests
  shell/ui/                      Shell dashboard and user-management tests
  gateway/                       Gateway tests
  deployment/                    Docker, Compose and Kubernetes deployment tests
  shared/                        Cross-service and tooling tests
  test-oidc/                     Test-only OIDC simulator
docs/                            Project and application documentation
  assets/                        Diagrams, screenshots, videos, and recording helper
.github/                         CI, agents, and pull-request workflow
AGENTS.md                        Repository-wide agent instructions
```

## Build and test

```powershell
dotnet build Devices.slnx
dotnet test Devices.slnx --no-build --no-restore
npm run test:components
node --import tsx --test tests\building-control\ui\building-access.test.ts tests\building-control\ui\placeable-access.test.ts tests\building-control\ui\wiring-routes.test.ts tests\building-control\ui\floor-view.test.ts tests\building-control\ui\room-state.test.ts tests\shared\record-demo.test.mjs tests\building-control\ui\building-design-view.test.ts tests\building-control\ui\building-editor.test.ts tests\building-control\ui\building-editor-ui.test.ts tests\building-control\ui\localization-en.test.ts tests\building-control\ui\simulator-react-model.test.ts tests\instrumentation\ui\instrumentation-localization.test.ts tests\instrumentation\ui\instrumentation-react-telemetry.test.ts
```

The PostgreSQL persistence tests require isolated PostgreSQL 18 test databases and connection-string environment variables; never point them at development data. See the [contributor guide](docs/contributing/contributor-guide.md#working-on-code-changes) for the variable names and isolation requirements.

## Agentic workflow

This repository uses an agentic build-review-rebuild workflow with independent reviews and pull request checks:

![Agentic workflow showing implementation, validation, independent reviews, pull request, and feedback loops for fixes before merge](docs/assets/diagrams/agentic-workflow.svg)

**Workflow process:**
1. Agent plans, implements, and runs applicable validation, including lint, type-checking, formatting, builds, and tests where relevant
2. Changes remain available for review; staging and grouping by scope are optional
3. Required reviewers (code, security if applicable, UX if applicable) independently evaluate the changes
4. Pull request is created or updated with implementation, build validation, test results, and review evidence
5. Actionable findings return to implementation; repeat validation and affected reviews after fixes
6. Report any review that could not be completed rather than treating it as passed
7. Human approves, requests changes, or merges when ready
8. Repository rules, when configured, enforce required checks and approvals before merge

Agent customization:

- [AGENTS.md](AGENTS.md) defines repository-wide clean-code, testing, documentation, review, and merge requirements.
- [Build/review/rebuild agent](.github/agents/build-review-rebuild.agent.md) coordinates implementation and validation.
- [Code reviewer](.github/agents/code-reviewer.agent.md) independently checks correctness, clean code, tests, documentation accuracy, and applicable coverage evidence. The CI threshold alone does not establish overall coverage or non-regression.
- [Security reviewer](.github/agents/security-reviewer.agent.md) independently checks applicable OWASP and supply-chain risks. Review is required for changes to external inputs, APIs, authentication or authorization, sensitive data handling, security controls, dependencies, or security workflows.
- [UX reviewer](.github/agents/ux-reviewer.agent.md) independently checks UI clarity, accessibility, responsive behavior, and state rendering.
- [Pull-request template](.github/PULL_REQUEST_TEMPLATE.md) records validation and reviewer evidence.
- [CI workflow](.github/workflows/ci.yml) checks frontend lint and types, .NET formatting, GitHub Actions workflows, builds and tests, Node.js logic, and Docker Compose. Its 50% coverage gate checks the first collected .NET report, not combined coverage.
- [Security workflow](.github/workflows/security.yml) runs dependency audits, pull-request dependency review, and CodeQL scans. Whether these checks are required for merge depends on repository rules and feature availability.

**Branch protection:** The intended workflow uses pull requests, CI, and human review. Enforcement depends on the repository's branch protection or rulesets; the workflow and agent instructions alone do not enforce approvals or prevent direct pushes.

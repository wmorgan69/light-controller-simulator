# Building Control

A .NET building control application with an interactive 3D lighting simulation and editor, plus a separate telemetry and instrumentation dashboard. A fresh installation starts with an empty building catalog; authorized users can create buildings with a four-floor initial design and edit their layouts. The shell selects among a deployment-limited set of buildings (10 by default), with per-building membership and invitations. The current connector simulates devices; physical IoT integration is not implemented.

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

## Overview

The project demonstrates:

- Device-style controller, room, sensor, light, fault, telemetry, and command state.
- HTTP APIs for inspecting and changing simulator state.
- Optional MQTT state publication, command handling, acknowledgements, retained state, and reconnect behavior.
- HTTP fallback telemetry for use without an MQTT broker.
- An interactive Three.js building with floor selection and room-level controls.
- A building editor with blank and default starting layouts, plan tools, drag-to-move, and save and activation.
- React and TypeScript frontends using Material UI and Vite.
- Live controller health, occupancy, lighting activity, faults, events, and PostgreSQL persistence.
- Unit-tested state transitions, revision handling, stale/offline behavior, and event persistence.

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
  Proxy --> Gateway("YARP gateway")
  Gateway -->|/ and /users| Shell("Shell and account management")
  Gateway -->|/building-control/| ControlSite("Building Control site")
  Gateway -->|/instrumentation/| InstrumentationSite("Instrumentation site")
  Gateway -->|/api/building-control/*| Control("Building Control API")
  Gateway -->|/api/instrumentation/*| Instrumentation("Instrumentation API")
  Instrumentation -->|HTTP snapshot polling| Control
  Control -->|control_app| Database[("PostgreSQL 18+ · devices<br/>control + telemetry schemas")]
  Instrumentation -->|telemetry_app| Database
  Control -->|TLS + control credentials| Broker("MQTT broker<br/>topic ACLs")
  Broker -->|TLS + telemetry credentials| Instrumentation
  classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
```

The two applications share one PostgreSQL database with separate `control` and `telemetry` schemas and least-privilege runtime/initialization roles. Fresh current schemas include building-scoped state and durable version markers; startup verifies rather than upgrades or resets them. PostgreSQL UUIDv7 primary keys are distinct from stable protocol IDs. Instrumentation polls Building Control over HTTP and can also ingest authenticated MQTT telemetry. Both schemas and the broker state use Compose volumes.

For a proposed production deployment connected to physical IoT devices, see the [production infrastructure proposal](docs/infrastructure/production-iot-architecture.md). It is not implemented. Invite-only accounts, Auth0 sign-in, account management, and JWT permission enforcement in Building Control and Instrumentation are implemented for the local Compose stack; building roles and production identity operations remain future work.

The applications currently use English localization resources. There is no language selector or automatic language switching.

## Applications

| Application | URL | Purpose |
|---|---|---|
| Shell | `http://localhost:5080/` | Sign-in, permission-aware applications and administrator user management |
| Building Control | `http://localhost:5080/building-control/` | 3D building view, room controls, faults, scenarios, and simulated device state |
| Lighting Instrumentation | `http://localhost:5080/instrumentation/` | Controller health, occupancy, lighting activity, faults, and events |

Sign in through the shell at `http://localhost:5080/`. The shell dashboard can create buildings when the account has `buildings:create` and select the active building for either site. Administrators can manage users at `/users`; role assignment remains in Auth0. The Auth0 tenant and initial-administrator setup are documented in the [development environment guide](docs/technical/development-environment.md#auth0-setup-and-first-administrator).

## Screenshots and demo

The demo page contains two walkthroughs: building navigation and live instrumentation, and creating a three-floor building from a blank design. The screenshots are separate examples captured at different times.

### Building Control

![Building Control showing the All floors overview with all four floors visible](docs/assets/screenshots/building-control.png)

![Building Control showing Floor 3 Collaboration Space selected with a sensor fault](docs/assets/screenshots/building-control-selected-floor.png)

[View the selected-floor screenshot at full size](docs/assets/screenshots/building-control-selected-floor.png)

### Building editor

![Building editor showing the Floor 1 plan with Open Workspace, Reception Office and Support Office](docs/assets/screenshots/building-editor.png)

### Lighting Instrumentation

![Lighting Instrumentation using HTTP fallback with four controllers, no active faults, six lights on, and one occupied room](docs/assets/screenshots/lighting-instrumentation.png)

[Watch both demos on GitHub Pages](https://wmorgan69.github.io/light-controller-simulator/demo.html) or download the [lighting walkthrough](docs/assets/videos/building-lighting-demo.webm) and [editor walkthrough](docs/assets/videos/building-editor-demo.webm).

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
- Plans
  - [Project plan](docs/plans/plan.md)
  - [Development environment specification](docs/plans/development-environment-spec.md)
  - [Building editor specification](docs/plans/building-editor-spec.md)
  - [Accounts and sign-in specification](docs/plans/accounts-and-sign-in-spec.md)
- [Building Control](docs/technical/building-control.md)
- [Simulated device connector](docs/technical/simulated-device-connector.md)
- [Building Instrumentation guide](docs/technical/building-instrumentation.md)
- [Development environment: setup and recovery](docs/technical/development-environment.md)
- [Production infrastructure proposal](docs/infrastructure/production-iot-architecture.md) - proposed AWS and Azure deployments, IoT integration and scaling

## Source layout

```text
Dockerfile                       Release-build, development, and proxy container stages
database/                        PostgreSQL control and telemetry initial schemas/ERDs
deploy/auth0/                    Auth0 development setup and Actions
deploy/docker/                   Compose stack, live-development overlay and local service setup
deploy/kubernetes/               Placeholder for a future Kubernetes deployment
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
  deployment/                    Docker setup and Compose tests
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

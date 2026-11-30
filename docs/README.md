# Building Lighting Documentation

## Table of contents

- [Architecture overview](#architecture-overview)
- [Production IoT architecture proposal](infrastructure/production-iot-architecture.md)
- [Project plan](plans/plan.md)
- [Development environment specification](plans/development-environment-spec.md)
- [Building editor specification](plans/building-editor-spec.md)
- [Accounts and sign-in specification](plans/accounts-and-sign-in-spec.md)
- [Multi-building and dashboard specification (implemented; validation pending)](plans/multi-building-dashboard-spec.md)
- [Building editor technical guide](technical/building-editor.md)
- [Development environment: setup and recovery](technical/development-environment.md)
- [Simulated device connector](technical/simulated-device-connector.md)
- [Changelog](CHANGELOG.md)
- [Applications](#applications)
- [Directory structure](#directory-structure)
- [Running the system](#running-the-system)
- [Screenshots and demo](#screenshots-and-demo)
- [UX design references](ux/README.md)
- [Shell and account management UX](ux/shell/ux.md)
- [Building dashboard UX and concepts](ux/building-dashboard/ux.md)
- [Frontend build and tests](#frontend-build-and-tests)
- [Quality and security](#quality-and-security)
- [Cost-aware agent workflow](contributing/contributor-guide.md#bounded-agent-workflow)
- [Testing](#testing)
- [Documentation map](#documentation-map)

## Architecture overview

The solution has three web sites, three APIs and a YARP backend-for-frontend gateway connected by shared contracts and optional MQTT telemetry. The shell offers sign-in, membership-aware navigation and administrator account management. Invite-only Accounts and Auth0 OIDC sign-in are implemented. Building Control and Instrumentation validate JWTs through `Devices.Security` and enforce hierarchical per-building roles; editor and owner actions also require MFA. Building Control uses a separate in-process simulator connector; it does not yet connect to physical devices.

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
  Gateway <-->|OIDC / Management API| Auth0("Auth0 tenant")
  Gateway -->|Bearer token / account status| AccountsApi("Accounts API")
  Gateway -->|gateway_app encrypted tickets| Database[("PostgreSQL 18+ · devices<br/>control · telemetry · accounts · gateway")]
  AccountsApi -->|accounts_app| Database
  Control -->|control_app| Database
  Instrumentation -->|telemetry_app| Database
  Control -->|authenticated| Broker("MQTT broker<br/>topic ACLs")
  Broker -->|authenticated telemetry| Instrumentation
  classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
```

Both web applications use shared contracts. The APIs share one PostgreSQL database with separate `control`, `telemetry`, `accounts` and `gateway` schemas and least-privilege runtime roles. Application-owned primary keys use PostgreSQL UUIDv7; protocol IDs remain separate. Instrumentation polls Building Control over HTTP and can also ingest MQTT telemetry. PostgreSQL and broker data use persistent Compose volumes. Auth0 is used only for the interactive local development sign-in; the test issuer is not in the default Compose stack.

The browser frontends are React applications written in strict TypeScript; the two device sites use Material UI. Vite builds all three sites into `wwwroot/dist` directories, with the shell assets in the gateway's `wwwroot/dist`. Docker copies the site assets to the gateway image, which serves them; the API projects do not serve static sites.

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
flowchart TD
  Sources("React + TypeScript sources") --> Install("Node 22 · npm ci")
  Install --> Build("npm run build<br/>strict typecheck + Vite")
  Build --> SimAssets("Simulator wwwroot/dist")
  Build --> InstAssets("Instrumentation wwwroot/dist")
  Build --> ShellAssets("Gateway wwwroot/dist<br/>shell")
  SimAssets --> Gateway("Gateway image<br/>three static sites")
  InstAssets --> Gateway
  ShellAssets --> Gateway
  Dotnet(".NET API + gateway source") --> Publish("Docker .NET publish")
  Publish --> Gateway
  Publish --> APIs("Building Control + Instrumentation APIs")
  Browser("Browser") --> Proxy("NGINX loopback ingress")
  Proxy --> Gateway
  Gateway -->|API routes| APIs
  classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
```

## Applications

- [Building Control](technical/building-control.md) - Interactive 3D building model, local building editor, simulated device state, scenarios, and MQTT publication.
- [Simulated device connector](technical/simulated-device-connector.md) - In-process simulator boundary, state, activation, and limitations.
- [Building editor](technical/building-editor.md) - Local editing, validation, API, persistence and recovery.
- [Lighting Instrumentation](technical/building-instrumentation.md) - Live controller health, room/lighting state, events, PostgreSQL persistence, and MQTT/HTTP transport status.

## Directory structure

```text
.
|-- Dockerfile
|-- database/
|   |-- control/
|   |-- telemetry/
|   |-- accounts/
|   `-- gateway/
|-- deploy/
|   |-- auth0/                Auth0 development setup and Actions
|   |-- docker-dev-setup.sh
|   |-- mqtt-tls-setup.sh
|   |-- docker/
|   |   |-- compose.yaml
|   |   |-- compose.dev.yaml
|   |   |-- ci/compose.test.yaml
|   |   `-- dev/
|   `-- kubernetes/
|-- package.json
|-- package-lock.json
|-- tsconfig.json
|-- vite.config.js
|-- src/
|   |-- accounts/api/          Invite-only account administration
|   |-- building-control/
|   |   |-- api/               Building Control API
|   |   `-- ui/                Simulator frontend and site assets
|   |-- instrumentation/
|   |   |-- api/               Instrumentation API
|   |   `-- ui/                Instrumentation frontend and site assets
|   |-- shell/ui/              Shell and user-management frontend
|   |-- gateway/               OIDC BFF, YARP and static hosting
|   `-- shared/
|       |-- Devices.Contracts/
|       |-- Devices.Connectors.Simulation/
|       |-- Devices.Security/
|       `-- frontend/          Shared account UI and localization
|-- tests/
|   |-- accounts/api/          Accounts and session tests
|   |-- building-control/api/  Simulator and Building Control API tests
|   |-- building-control/ui/   Building Control browser and component tests
|   |-- instrumentation/api/   Instrumentation API and telemetry tests
|   |-- instrumentation/ui/    Instrumentation browser and component tests
|   |-- shell/ui/              Shell component tests
|   |-- gateway/               Gateway tests
|   |-- deployment/            Docker setup and Compose tests
|   |-- shared/                Cross-service and tooling tests
|   `-- test-oidc/             Test-only OIDC simulator; not used by default Compose
`-- docs/
    |-- assets/
    |   |-- diagrams/
    |   |-- screenshots/
    |   `-- videos/
    |-- contributing/
    |-- plans/
    |-- technical/
    `-- ux/
        |-- building-control/
        |   |-- main/
        |   `-- editor/
        |-- building-dashboard/
        `-- instrumentation/
```

Generated `bin/`, `obj/`, `wwwroot/dist/`, database volume contents, and local secret files are runtime/development artifacts and are not source documentation.

## Running the system

Follow the [development environment guide](technical/development-environment.md) for database/Auth0 credential provisioning, Auth0 application and MFA setup, first-administrator bootstrap, Compose commands and shutdown. The release-build mode uses `deploy/docker/compose.yaml`; the live-development overlay adds `compose.dev.yaml`. Both modes use PostgreSQL 18+, MQTT credentials, NGINX, the YARP gateway and the same persistent volumes. Sign in at `/auth/login?returnUrl=%2F` through the local gateway; Building Control is at `/building-control/` and Instrumentation at `/instrumentation/`. Port `5081` is retired. The single published port can be overridden. The [Kubernetes directory](../deploy/kubernetes/README.md) is a placeholder, not a deployment.

The direct-host applications are not a self-contained alternative: each requires configured PostgreSQL connections and JWT validation. Building access and actions require the appropriate membership role; editor actions also require MFA. Browser sign-in is provided by the gateway and is not a direct-host authentication mechanism. Do not expose direct listeners, Compose ports, database or broker outside the local machine. Local users and processes share the environment's trust boundary; development credentials are not production secret storage.

## Screenshots and demo

The [root README](../README.md#screenshots-and-demo) includes screenshots of both applications and the editor. The [demo page](demo.html) and its [GitHub Pages version](https://wmorgan69.github.io/light-controller-simulator/demo.html) present two short videos with text summaries: orbit, pan and zoom in the default building and its floor views, presence, sensor fault, the occupancy demo and dashboard updates; and a blank-to-three-floor editor walkthrough. A recording-only address strip shows the actual local site URL in the lighting walkthrough. The editor example contains two offices on Floor 1, a large and a small office on Floor 2, and a meeting room on Floor 3, with 20 lights in total. Screenshots are in [`assets/screenshots/`](assets/screenshots/) and videos in [`assets/videos/`](assets/videos/). Diagrams are in [`assets/diagrams/`](assets/diagrams/).

The GitHub Pages deployment publishes this `docs/` directory when changes are pushed to `main`. Enable **Settings > Pages > Build and deployment > Source > GitHub Actions** in the repository to activate the deployment workflow.

An alternative main walkthrough and baseline screenshots can be captured with [record-demo.mjs](assets/record-demo.mjs). This helper records a different scenario from the published lighting video: it uses Floor 2's Meeting Office for presence and the sensor fault, with a baseline occupied room on Floor 1. Install the frontend dependencies with `npm ci` and use a Playwright environment supporting local module imports and `page.screencast`: import `captureBuildingLightingDemo` and call `await captureBuildingLightingDemo(page, outputDirectory)` with a visible page. The helper uses `tsx` to load TypeScript camera presets; the Integrated Browser's code runner may not support importing local modules directly. Its defaults use the single gateway origin at `http://localhost:5080/building-control/` and `/instrumentation/`; pass `simulatorUrl` and `instrumentationUrl` in the optional third argument to use other instances. The output directory must contain writable `screenshots/` and `videos/` subdirectories. The helper resets the building and restores a baseline occupancy/fault state when it finishes; use isolated instances and databases to avoid changing other users' state. The checked-in walkthroughs, selected-floor screenshot and editor screenshot were captured separately, not by this helper.

If the process or browser is terminated, cleanup may not run: check the simulator state and reset it if needed. Verify that the recording completed before publishing it; an interrupted output may be incomplete.

For UX review of a local video when the reviewer cannot decode it, the parent agent can follow the [video-review skill](../.github/skills/video-review/SKILL.md) to extract timestamped frames with a locally installed FFmpeg. The reviewer remains read-only; sampled frames do not verify continuous motion, audio, or live interaction.

```mermaid
flowchart LR
  Video["Local video"] --> Parent["Parent agent"]
  Parent -->|Local FFmpeg| Frames["Timestamped frames"]
  Frames --> Reviewer["Read-only UX reviewer"]
```

## Quality and security

The project combines automated checks with guidance for manual reviews:

- **Code coverage**: CI checks that the first collected coverage report meets the current 50% threshold. A 90% threshold is a future goal, not the current enforced threshold; this check does not calculate combined solution coverage.
- **Security review (OWASP Top 10)**: Repository instructions call for a `security-reviewer` agent review for changes to existing or new external inputs, API endpoints, authentication/authorization, sensitive data handling, security controls, dependencies, or security workflows; otherwise record not applicable with a reason. The CI workflow does not enforce that agent review.
- **Dependency updates**: Dependabot is configured for NuGet, npm, and GitHub Actions; it requires supported manifests and the relevant GitHub features to operate.
- **Automated security checks**: CI audits npm and NuGet dependencies, reviews dependency changes on pull requests, and runs CodeQL; GitHub security feature availability and branch protection must be configured separately.
- **Branch protection**: Required status checks and approvals depend on repository rules configured in GitHub; agent instructions alone do not enforce them.

See [Branch Protection Configuration](contributing/branch-protection.md) and [Quality & Security Implementation Guide](contributing/quality-and-security.md) for setup instructions, recommended approaches for reaching 90% coverage, and troubleshooting.

The [bounded agent workflow](contributing/contributor-guide.md#bounded-agent-workflow) documents scoped instructions, diff-first handoffs, shared validation/browser evidence, conditional specialist review, and incremental re-review. Local task scoping does not bypass full required PR CI.

## Frontend build and tests

Use Node.js 22.22.2 or later in the 22.x line, 24.15.0 or later in the 24.x line, or 26 or later, and npm from the Node installation. CI uses Node.js 22. From the repository root, install the locked dependencies and build the applications:

```powershell
npm ci
npm run lint
npm run test:lint
npm run test:standalone
npm run typecheck
npm run build
```

`npm run build` also runs `npm run typecheck` before bundling the simulator, instrumentation and shell. TypeScript checks both frontend source and TypeScript tests with `strict: true` and emits no JavaScript; Vite writes `app.js` and `app.css` under each site's `wwwroot/dist` (the shell uses the gateway's directory).

Run the Auth0 development setup tests with `python tests/deployment/auth0-dev-setup.test.py`. POSIX terminal-specific cases are skipped on Windows and run in Linux CI.

ESLint checks frontend JavaScript and TypeScript for selected correctness, React Hooks, and JSX accessibility issues. It uses Babel's TypeScript parser rather than type-aware ESLint rules; `npm run typecheck` remains the type checker. The lint configuration tests exercise representative rules and the pinned minimatch override used to address GHSA-g3hv-75wg-m249 in the accessibility plugin. Revisit the override when the plugin supports a patched version directly.

Run React component tests in jsdom, optionally collecting V8 coverage for frontend source (excluding entry points and type-only files):

```powershell
npm run test:components
npm run test:components:coverage
```

The simulator component tests replace the WebGL scene because jsdom cannot render it; coverage includes that untested scene, and is distinct from the .NET CI coverage threshold. These tests do not replace browser or visual verification. Run the existing browser-side logic tests with Node's built-in test runner:

```powershell
node --import tsx --test tests\building-control\ui\building-access.test.ts tests\building-control\ui\placeable-access.test.ts tests\building-control\ui\wiring-routes.test.ts tests\building-control\ui\floor-view.test.ts tests\building-control\ui\room-state.test.ts tests\shared\record-demo.test.mjs tests\building-control\ui\localization-en.test.ts tests\building-control\ui\building-design-view.test.ts tests\building-control\ui\building-editor.test.ts tests\building-control\ui\building-editor-ui.test.ts tests\building-control\ui\simulator-react-model.test.ts
node --import tsx --test tests\instrumentation\ui\instrumentation-localization.test.ts tests\instrumentation\ui\instrumentation-react-telemetry.test.ts
```

See the [simulator guide](technical/building-control.md#running-and-testing) and [instrumentation guide](technical/building-instrumentation.md#running-and-testing) for application-specific commands.

## Testing

```powershell
dotnet build Devices.slnx
dotnet format Devices.slnx --verify-no-changes --no-restore
dotnet test Devices.slnx --no-build --no-restore
```

The PostgreSQL persistence tests require isolated PostgreSQL 18 test databases and connection-string environment variables; never point them at development data. Accounts/Gateway tests use separate runtime and migration-role connections and an isolated `devices_accounts_test_*` database. See the [contributor guide](contributing/contributor-guide.md#working-on-code-changes) for names and isolation requirements.

The CI workflow also checks GitHub Actions files with a checksum-verified, pinned actionlint release, runs frontend lint and tests, builds both container images (including the npm frontend build), and smoke-tests the BFF through the test-only OIDC issuer, first-administrator bootstrap and PKCE sign-in. It creates a building in the initially empty catalog and checks owner-authorized, building-scoped HTTP and MQTT telemetry with Docker Compose. Its service-recreation check primes Instrumentation's temporary membership cache and leaves MQTT running, so it does not isolate database recovery from retained broker state. Actionlint's optional shellcheck and pyflakes integrations are not enabled.

## Documentation map

| Document | Covers |
|---|---|
| [Building Control](technical/building-control.md) | 3D model, controls, state model, APIs, MQTT commands, scenarios, source map |
| [Simulated device connector](technical/simulated-device-connector.md) | Connector contracts, in-process state, activation and limitations |
| [Building editor](technical/building-editor.md) | Editing, validation, editor API, persistence and recovery |
| [Building Instrumentation](technical/building-instrumentation.md) | Lighting dashboard design, telemetry flow, persistence, stale/offline behavior, source map |
| [Development environment](technical/development-environment.md) | Compose setup, local access, release-build and live-development modes, PostgreSQL backup and restore limitations |
| [Production IoT architecture proposal](infrastructure/production-iot-architecture.md) | Proposed AWS and Azure deployments, user accounts and sign-in, IoT integration, phased scaling approach and security |
| [UX design references](ux/README.md) | Shared design baseline, app-specific design guides, and desktop and mobile references |
| [Project plan](plans/plan.md) | Goals, delivery phases, implementation decisions, acceptance criteria |
| [Development environment specification](plans/development-environment-spec.md) | Requirements and remaining validation for the local Compose environment; see the [implementation guide](technical/development-environment.md) for current behavior |
| [Building editor specification](plans/building-editor-spec.md) | Current editor workflow, validation, storage, access limits, and remaining gaps |
| [Accounts and sign-in specification](plans/accounts-and-sign-in-spec.md) | Accounts API, Auth0 sign-in, session security and audit behavior; implementation status and later phases |
| [Multi-building and dashboard specification](plans/multi-building-dashboard-spec.md) | Building-scoped runtime, membership, invitations and implemented map dashboard; remaining validation |
| [Changelog](CHANGELOG.md) | Project history, recorded commits, and upcoming changes |
| [Contributor Guide](contributing/contributor-guide.md) | Cost-aware scoped agent workflow, diff-first review, shared evidence, code coverage, testing, and security review |
| [Branch Protection Configuration](contributing/branch-protection.md) | CI/CD enforcement, GitHub status checks, Codecov setup |
| [Quality & Security Implementation](contributing/quality-and-security.md) | Coverage threshold strategy, reaching 90%, security review workflow, Dependabot setup |

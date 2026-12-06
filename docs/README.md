# Building Lighting Documentation

## Table of contents

- [Architecture overview](#architecture-overview)
- [Architectural evolution](technical/architecture-evolution.md)
- [Production IoT architecture proposal](infrastructure/production-iot-architecture.md)
- [Project plan](plans/plan.md)
- [Development environment specification](plans/development-environment-spec.md)
- [Kubernetes deployment: isolated Kiri development stack](../deploy/kubernetes/README.md)
- [Kubernetes deployment specification](plans/kubernetes-deployment-spec.md)
- [Building editor specification](plans/building-editor-spec.md)
- [Instrumentation traffic monitor specification](plans/instrumentation-traffic-monitor-spec.md)
- [Accounts and sign-in specification](plans/accounts-and-sign-in-spec.md)
- [Self-service sign-up, building allowance and map consent (proposed)](plans/self-service-signup-spec.md)
- [OpenAPI and gateway documentation (proposed)](plans/openapi-gateway-spec.md)
- [Scaling and availability plan (proposed)](plans/scaling-plan.md)
- [Multi-building and dashboard specification (locally deployed; live validation gaps documented)](plans/multi-building-dashboard-spec.md)
- [SPA shell and microsite integration](plans/microsite-spa-spec.md)
- [SPA shell and microsite technical guide](technical/spa-shell.md)
- [Accounts and gateway technical guide](technical/accounts-and-gateway.md)
- [Building editor technical guide](technical/building-editor.md)
- [Development environment: setup and recovery](technical/development-environment.md)
- [Git workflows and pull request checks](technical/git-workflows.md)
- [Simulated device connector](technical/simulated-device-connector.md)
- [Changelog](CHANGELOG.md)
- [Branch UAT guide](uat/branch-uat.md)
- [Applications](#applications)
- [Directory structure](#directory-structure)
- [Running the system](#running-the-system)
- [Screenshots and demo](#screenshots-and-demo)
- [UX design references](ux/README.md)
- [Design evolution](ux/design-evolution.md)
- [Shell and account management UX](ux/shell/ux.md)
- [Building dashboard UX and concepts](ux/building-dashboard/ux.md)
- [Building editing verification design](ux/building-dashboard/mfa-editing.md)
- [Frontend build and tests](#frontend-build-and-tests)
- [Quality and security](#quality-and-security)
- [Cost-aware agent workflow](contributing/contributor-guide.md#bounded-agent-workflow)
- [Testing](#testing)
- [Documentation map](#documentation-map)

## Architecture overview

The solution has three separately built frontends, three APIs and a YARP backend-for-frontend gateway connected by shared contracts and optional MQTT telemetry. The shell offers sign-in, membership-aware navigation and administrator account management. Invite-only Accounts and Auth0 OIDC sign-in are implemented. Building Control and Instrumentation validate JWTs through `Devices.Security` and enforce hierarchical per-building roles; protected editor mutations and owner actions also require MFA. Role-authorized editor reads and local drafts do not. Building Control uses a separate in-process simulator connector; it does not yet connect to physical devices.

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
  Gateway <-->|OIDC| Auth0("Auth0 tenant")
  AccountsApi -->|Management API and M2M| Auth0
  Gateway -->|Bearer token / account status| AccountsApi("Accounts API")
  Gateway -->|gateway_app encrypted tickets| Database[("PostgreSQL 18+ · devices<br/>control · telemetry · accounts · gateway")]
  AccountsApi -->|accounts_app| Database
  Control -->|control_app| Database
  Instrumentation -->|telemetry_app| Database
  Control -->|authenticated| Broker("MQTT broker<br/>topic ACLs")
  Broker -->|authenticated telemetry| Instrumentation
  classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
```

Both device applications use shared contracts. The APIs share one PostgreSQL database with separate `control`, `telemetry`, `accounts` and `gateway` schemas and least-privilege runtime roles. Application-owned primary keys use PostgreSQL UUIDv7; protocol IDs remain separate. Instrumentation polls Building Control over HTTP and can also ingest MQTT telemetry. PostgreSQL, broker data and gateway encryption keys use persistent Compose volumes. Auth0 supplies interactive sign-in, JWT metadata, provider administration and M2M tokens; the test issuer is not in the default Compose stack.

The browser frontends are React applications written in strict TypeScript; the two device sites use Material UI. Vite builds all three sites into `wwwroot/dist` directories, with the shell assets in the gateway's `wwwroot/dist`. Docker copies the site assets to the gateway image, which serves them; the API projects do not serve static sites. The shell loads the separately built site modules for same-tab SPA navigation; see the [integration notes](plans/microsite-spa-spec.md#implementation-notes) for the contract and validation status.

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
- [SPA shell and microsites](technical/spa-shell.md) - Frontend modules, same-tab routing, session binding, draft guards and lifecycle cleanup.
- [Accounts and gateway](technical/accounts-and-gateway.md) - Invite-only identity, Auth0 sign-in, server sessions, account administration, MFA and revocation.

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
|   |-- docker-dev-start.sh  Build and start the local Compose stack
|   |-- kubernetes-dev-start.sh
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

Follow the [development environment guide](technical/development-environment.md) for database/Auth0 credential provisioning, Auth0 application and MFA setup, first-administrator bootstrap, Compose commands and shutdown. The release-build mode uses `deploy/docker/compose.yaml`; the live-development overlay adds `compose.dev.yaml`. Both modes use PostgreSQL 18+, MQTT credentials, NGINX, the YARP gateway and the same persistent volumes. Sign in at `/auth/login?returnUrl=%2F` through the local gateway; Building Control is at `/building-control/` and Instrumentation at `/instrumentation/`. Port `5081` is retired. The single published port can be overridden. An optional isolated Kiri/Kubernetes deployment is documented in the [Kubernetes guide](../deploy/kubernetes/README.md); authenticated application acceptance remains outstanding.

The direct-host applications are not a self-contained alternative: each requires configured PostgreSQL connections and JWT validation. Building access and actions require the appropriate membership role; editor mutations and owner actions also require MFA, while role-authorized editor reads and local drafts do not. Browser sign-in is provided by the gateway and is not a direct-host authentication mechanism. Do not expose direct listeners, Compose ports, database or broker outside the local machine. Local users and processes share the environment's trust boundary; development credentials are not production secret storage.

## Screenshots and demo

The [root README](../README.md#screenshots-and-demo) has a gallery of the landing/sign-in page, building dashboard, Building Control, Users & access, Lighting Instrumentation and split view, followed by a demo link. The [UX references](ux/README.md) include current desktop and mobile editor captures and retain the earlier [room-resize screenshot](ux/building-control/editor/history/resize-capture-03-12-2026.png) as historical evidence. The [demo page](demo.html) and its [GitHub Pages version](https://wmorgan69.github.io/light-controller-simulator/demo.html) contain screenshots and three VP9 WebM videos with text summaries. The recordings use deliberately slower, clearly labelled chapters:

- **Sign-in and creation:** test-OIDC sign-in, creating a one-storey studio with a room and light on camera, activating and viewing it, then creating and activating the four-floor template. After each build, the dashboard shows the selected building and real map imagery. The illustrative Carrigaline locations are `51.8139, -8.3986` and `51.81412, -8.39825`, about 34 metres apart. Split view shows live presence and a sensor fault, then scrolls through Instrumentation traffic, controller details and events before the Users screen and Building access Members/Invitations tabs. No invitations or membership changes are submitted.
- **Lighting:** split-view presence and sensor faults, followed by traffic pause/resume.
- **Editor:** creating a one-floor building with a warehouse, two offices and ten lights (eight warehouse lights and one per office), then dragging the warehouse resize handle from 14 × 8 m to 16 × 10 m, Undo and reselect, Redo and reselect, saving/activating and inspecting the result in 3D. Door and walkway creation are not demonstrated.

The creation action is **Create building and open editor**. Dashboard-launched editor URLs carry `returnTo=dashboard`, so **Exit editor** returns to the dashboard with that building selected; unsaved-change confirmation still applies.

### Repeat the recordings

The scenario sources are saved beside their videos: [sign-in and creation](assets/videos/signin-create-building.mjs), [lighting](assets/videos/building-lighting-demo.mjs) and [editor](assets/videos/building-editor-demo.mjs), with [shared recording helpers](assets/videos/recording.mjs). The [video README](assets/videos/README.md) documents the standalone runner, prerequisites, verification and [guarded cleanup SQL](assets/videos/cleanup-demo-buildings.sql). Each scenario exports `run(page, options)` for a visible Playwright page supporting `page.screencast`. Use only the isolated local demo stack and synthetic test identity, not production or another user's buildings. Sign out before the creation scenario and open a fresh visible page; sign in before the editor or lighting scenario. The test issuer completes sign-in without a password.

```js
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { run } from './docs/assets/videos/signin-create-building.mjs';
const outputDirectory = '<existing-absolute-session-directory>';
const createdBuildings = [];
const result = await run(page, {
  baseUrl: 'http://localhost:5099',
  nameSuffix: 'demo-unique-run',
  record: false,
  onBuildingCreated: async building => {
    createdBuildings.push(building);
    await writeFile(join(outputDirectory, 'created-buildings.json'), JSON.stringify(createdBuildings, null, 2));
  }
});
```

Dry-run first with `record: false`, then sign out and repeat on a fresh visible page with a different unique `nameSuffix`, `record: true` and an absolute `videoPath` in session storage. Direct creation calls default an omitted `nameSuffix` to `Carrigaline`; use a different suffix when that name is already in use. Direct editor calls still require a suffix. The shared capture path rejects repository outputs, including symlink targets. Creation and editor require an `onBuildingCreated` callback that durably persists cleanup IDs immediately, including during rehearsals; the standalone runner supplies it automatically. Use a fresh output directory for each run. The creation scenario returns `communityId`; pass it as `buildingId` to the lighting script. The editor script creates its own warehouse during recording. Both creation and editor runs retain their newly created buildings; dry runs also create buildings. The creation scenario leaves a sensor fault active in its community building. The lighting script resets and changes only its supplied demo building, leaving the demonstrated sensor fault active. Never pass an unrelated building ID.

Helpers establish and verify a 1600-by-1200 CSS viewport, compensate for browser zoom, size the recording from actual PNG capture dimensions to avoid padded borders, and reject clipped action targets rather than recording them unseen. Chapters and short result holds are intentional recording delays, not test synchronization. State assertions wait for real UI/API results. `try/finally` finalizes even a failed partial recording; do not publish partial failures. Review the decoded video, verify its duration is no longer than five minutes, and encode to VP9 before copying successful outputs to the matching WebM filenames here. The recordings have no audio; the [demo page](demo.html) provides text summaries.

The captures use real services, persistence and simulated-device telemetry in an isolated Compose stack, with the repository's test OIDC issuer and a synthetic administrator. They do not prove live Auth0 login, password entry or an interactive MFA challenge. The refreshed map screenshots load real MapTiler Road and Satellite imagery with attribution, after consent; the markers are illustrative, not surveyed footprints. The studio starts at latitude `51.8139`, longitude `-8.3986`; the community centre is another illustrative nearby location. The studio has one room and one light on one floor. The warehouse editor example has one floor, three rooms and ten lights: eight in the warehouse and one in each office. Screenshots are in [`assets/screenshots/`](assets/screenshots/) and videos in [`assets/videos/`](assets/videos/). Diagrams are in [`assets/diagrams/`](assets/diagrams/).

The refreshed [Map privacy](assets/screenshots/map-privacy.png), [Layers](assets/screenshots/map-layers.png), [Satellite map](assets/screenshots/building-dashboard-satellite.png), [single-storey studio](assets/screenshots/single-storey-building.png), [studio editor](assets/screenshots/single-storey-editor.png) and [live sensor fault](assets/screenshots/lighting-instrumentation-fault.png) captures show additional states. The building list includes current Operational/Fault status; the fault label counts affected controllers. The traffic chart shows application-level MQTT messages, HTTP snapshot polls and fault observations, not device pings or packet capture. Its bounded in-memory history and separate fault snapshot can be incomplete; see the [traffic monitor specification](plans/instrumentation-traffic-monitor-spec.md). People and access [members and Modify](assets/screenshots/people-access-members.png) and [invitations](assets/screenshots/people-access-invitations.png) now also use the real isolated APIs and persistence, not mocked responses. The fictional invitation is handled by the test identity provider; these captures do not establish real email delivery, invitation acceptance or role-change success. Screenshots are separate saved states, not frames taken from the published video.

The GitHub Pages deployment publishes this `docs/` directory from `main`. A historical copy of the `proto` demo from PR #7 is available at [`proto/demo.html`](proto/demo.html) and [on GitHub Pages](https://wmorgan69.github.io/light-controller-simulator/proto/demo.html); its matching video assets are stored alongside the copy, leaving the current root demo unchanged. Enable **Settings > Pages > Build and deployment > Source > GitHub Actions** in the repository to activate the deployment workflow.

The older [record-demo.mjs helper](assets/videos/record-demo.mjs) remains available for an alternative walkthrough and baseline screenshots; it is not the source of the current focused recordings. It uses Floor 2's Meeting Office for presence and the sensor fault, with a baseline occupied room on Floor 1, and requires the four-floor initial design. Install the frontend dependencies with `npm ci` and use a Playwright environment supporting local module imports and `page.screencast`. Import `captureBuildingLightingDemo` and call `await captureBuildingLightingDemo(page, outputDirectory, { simulatorUrl, instrumentationUrl })` with a visible page. Supply URLs such as `http://localhost:5082/building-control/?buildingId=<UUID>` and `http://localhost:5082/instrumentation/?buildingId=<same-UUID>` for the same isolated building. Requests target that building's API; unscoped URLs are not a supported recording target. The helper waits for each scenario control to become visible and paint before displaying its chapter so the preceding instrumentation result is not mislabeled.

The older helper uses `tsx` to load TypeScript camera presets; the Integrated Browser's code runner may not support importing local modules directly. In that case, load the shared helper and selected scenario source into one runner call, removing only the module import/export declarations. The output directory for the older helper must contain writable `screenshots/` and `videos/` subdirectories. It resets the building and restores a baseline occupancy/fault state when it finishes; use isolated instances and databases to avoid changing other users' state. The selected-floor and editor screenshots are separate captures.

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
| [Architectural evolution](technical/architecture-evolution.md) | Historical SQLite/two-app baseline, PostgreSQL/Compose, Auth0/API boundaries, current SPA and multi-building ownership, and proposed cloud options |
| [Building Control](technical/building-control.md) | 3D model, controls, state model, APIs, MQTT commands, scenarios, source map |
| [Simulated device connector](technical/simulated-device-connector.md) | Connector contracts, in-process state, activation and limitations |
| [Building editor](technical/building-editor.md) | Editing, validation, editor API, persistence and recovery |
| [Building Instrumentation](technical/building-instrumentation.md) | Lighting dashboard design, telemetry flow, persistence, stale/offline behavior, source map |
| [Development environment](technical/development-environment.md) | Compose setup, local access, release-build and live-development modes, PostgreSQL backup and restore limitations |
| [Git workflows](technical/git-workflows.md) | Pull request checks, security scans, review gates and GitHub Pages deployment |
| [SPA shell and microsites](technical/spa-shell.md) | Routes, separately built module contract, session rechecks, navigation guards, dashboard and map privacy |
| [Accounts and gateway](technical/accounts-and-gateway.md) | Identity and account APIs, OIDC sessions, MFA claim policies, invitations, revocation and configuration |
| [Production IoT architecture proposal](infrastructure/production-iot-architecture.md) | Implemented Auth0/BFF/Accounts baseline, proposed AWS and Azure deployments, optional Cognito migration, IoT integration, phased scaling and security |
| [UX design references](ux/README.md) | Shared design baseline, app-specific design guides, and desktop and mobile references |
| [Design evolution](ux/design-evolution.md) | Historical interfaces, UX/UI explorations and current shared-workspace screenshots, with implementation-status labels |
| [Project plan](plans/plan.md) | Goals, delivery phases, implementation decisions, acceptance criteria |
| [Development environment specification](plans/development-environment-spec.md) | Requirements and remaining validation for the local Compose environment; see the [implementation guide](technical/development-environment.md) for current behavior |
| [Building editor specification](plans/building-editor-spec.md) | Current editor workflow, validation, storage, access limits, and remaining gaps |
| [Instrumentation traffic monitor specification](plans/instrumentation-traffic-monitor-spec.md) | Building-scoped traffic monitoring, UX, access, retention, and limitations |
| [Accounts and sign-in specification](plans/accounts-and-sign-in-spec.md) | Accounts API, Auth0 sign-in, session security and audit behavior; implementation status and later phases |
| [Self-service sign-up specification (proposed)](plans/self-service-signup-spec.md) | Self-registration, 10 created buildings per user, shared access and optional map consent |
| [Scaling and availability plan (proposed)](plans/scaling-plan.md) | Phased health checks, replica safety, ingestion, ownership, heartbeats and production availability |
| [Multi-building and dashboard specification](plans/multi-building-dashboard-spec.md) | Building-scoped runtime, membership, invitations and implemented map dashboard; remaining validation |
| [Changelog](CHANGELOG.md) | Project history, recorded commits, and upcoming changes |
| [Contributor Guide](contributing/contributor-guide.md) | Cost-aware scoped agent workflow, diff-first review, shared evidence, code coverage, testing, and security review |
| [Branch Protection Configuration](contributing/branch-protection.md) | CI/CD enforcement, GitHub status checks, Codecov setup |
| [Quality & Security Implementation](contributing/quality-and-security.md) | Coverage threshold strategy, reaching 90%, security review workflow, Dependabot setup |

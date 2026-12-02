# Kubernetes deployment specification

**Status: implemented; local application acceptance remains incomplete.** The
portable Kustomize base, Kiri overlay, fail-closed deployment entrypoint, and
operating guide are implemented. Before the Auth0 proxy was added, Kiri
API/image-import, storage, DNS, pod security-context, and NetworkPolicy
capabilities were validated independently. A seven-deployment live application
run also completed pre-proxy with explicitly allow-listed Compose Auth0
settings and independent infrastructure credentials; all deployments became
ready, schema Jobs completed, and landing-page and login-redirect checks passed.
The current proxy adds an eighth deployment, `auth0-proxy`; its rollout,
NetworkPolicy enforcement and API-to-Auth0 path have not been verified live.
Callback/logout/web-origin registration for port 5082 and full authenticated
acceptance remain unverified. This is a separate development option, not a
replacement for Docker Compose or a production hosting design.

## Table of contents

- [Purpose and scope](#purpose-and-scope)
- [Current baseline](#current-baseline)
- [Architecture](#architecture)
- [Manifest and script layout](#manifest-and-script-layout)
- [Deployment workflow](#deployment-workflow)
- [Configuration and access](#configuration-and-access)
- [State, startup and rollouts](#state-startup-and-rollouts)
- [Compose isolation](#compose-isolation)
- [Validation and acceptance](#validation-and-acceptance)
- [Delivery sequence and open decisions](#delivery-sequence-and-open-decisions)
- [Related documentation](#related-documentation)

## Purpose and scope

- Use standard Kubernetes resources and Kustomize for application configuration.
- Support Kiri on Windows through its local Kubernetes cluster, with a Bash
  deployment script run from Linux or WSL at the repository root.
- Deploy release-built images, all three browser sites through the gateway,
  PostgreSQL, authenticated TLS MQTT and the existing Auth0 development integration.
- Preserve current API, browser, authorization, MFA, HTTP polling and MQTT behavior.
- Keep Compose files, startup scripts, credentials and data working unchanged.
- Document prerequisites, startup, access, redeployment, diagnostics and recovery.

The initial release is local development only: one replica per application,
no horizontal autoscaling, no high availability, no public ingress or tunnels,
no physical-device integration and no live source watchers. Cloud provisioning,
managed databases, production TLS/identity operations and additional supported
clusters require separate designs and validation.

Portable manifests do not imply universal cluster support. Kiri is the first
tested target; another cluster needs an explicit overlay for its storage, image
delivery, ingress and secret-management requirements.

## Current baseline

The [Dockerfile](../../Dockerfile) provides `simulator`, `instrumentation`,
`accounts` and `gateway` application targets. The gateway image contains the shell
and both microsites; separate frontend pods are unnecessary. Its `proxy` target
currently packages development NGINX startup checks.

The [Compose stack](../../deploy/docker/compose.yaml) also runs PostgreSQL 18,
Mosquitto and control/telemetry one-shot schema initializers. Accounts and Gateway
initialize their own schemas at startup with separate migration credentials.
Building Control maintains per-building PostgreSQL advisory owner leases and
in-memory simulator state; this is not distributed fencing or high availability.
Instrumentation polls and subscribes inside its web process, so extra replicas
can duplicate ingestion.

The [Kubernetes directory](../../deploy/kubernetes/README.md) contains the
implemented operating guide, base, and Kiri overlay. The verified local target
is Kiri 0.3.0 with a single-node k3s cluster, context `kiri`, Kubernetes
`v1.37.1+k3s1`, containerd image import, and the `local-path` StorageClass.
Kiri's Windows integration keeps kubeconfig inside its engine; a private
user-side copy is required. Application/Auth0 acceptance remains outstanding.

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
flowchart TD
  Browser("Local browser") -->|localhost:5082| Forward("kubectl port-forward<br/>127.0.0.1 only")
  Forward --> Proxy("Development NGINX<br/>namespace: devices-local")
  Proxy --> Gateway("Gateway and three sites")
  Gateway --> Control("Building Control API<br/>one owner")
  Gateway --> Instrumentation("Instrumentation API<br/>one ingestor")
  Gateway --> Accounts("Accounts API")
  Instrumentation -->|M2M HTTP polling| Control
  Control --> Accounts
  Accounts -->|session revocation| Gateway
  Gateway --> Database[("PostgreSQL 18<br/>four application schemas")]
  Control --> Database
  Instrumentation --> Database
  Accounts --> Database
  Control <-->|TLS and topic ACLs| Broker("MQTT broker")
  Broker -->|TLS telemetry| Instrumentation
  Gateway --> Keys[("Persistent gateway keys")]
  Database --> Data[("Persistent database storage")]
  Broker --> Retained[("Persistent broker storage")]
  Gateway -->|HTTPS CONNECT| Auth0Proxy("Auth0 egress proxy")
  Control -->|HTTPS CONNECT| Auth0Proxy
  Instrumentation -->|HTTPS CONNECT| Auth0Proxy
  Accounts -->|HTTPS CONNECT| Auth0Proxy
  Auth0Proxy -->|TCP 443| Auth0("External Auth0 development tenant")
  classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
```

The diagram shows principal paths, not all Auth0 calls: APIs also fetch JWT
metadata, and Accounts, Building Control and Instrumentation use their configured
provider administration or M2M clients. Map tiles remain browser-to-provider.

Use ClusterIP services only, with no default Ingress, NodePort or LoadBalancer.
Start with an explicit loopback port-forward to NGINX. Cluster networking is not
a security boundary against other workloads or a privileged cluster operator.

## Manifest and script layout

Files under `deploy/kubernetes/`:

| Path | Responsibility |
|---|---|
| `README.md` | Implemented prerequisites, commands, limitations and recovery. |
| `base/` | Standard workload, service, configuration and persistent-volume-claim resources; no credentials or Kiri-specific image plumbing. |
| `overlays/kiri/` | Local namespace, storage selection, development settings and target-specific patches. |
| `../kubernetes-dev-start.sh` | Preflight, build/image delivery, configuration, ordered deployment and bounded readiness checks. |

Use Kustomize rather than adding Helm or another templating dependency. Keep the
base reusable, but do not claim it is deployable without target configuration.
Kubernetes-specific NGINX configuration belongs here; do not copy the Compose
configuration unchanged because its resolver is Docker-specific.

## Deployment workflow

The script must:

1. Provide `--help`, reject unknown or invalid arguments, and stop on command
   failures. Required options include an explicit target and Kubernetes context;
   initially only `--target kiri` is supported.
2. Verify required tools, Kubernetes API access, target identity, storage support,
   input configuration and credentials before mutating resources. Use explicit
   `--context` and namespace arguments on every Kubernetes operation; never
   change the user's current context, Docker context or namespace.
3. Check Kiri's cluster is available. If absent, report the verified start
   procedure and stop; do not start, replace or reset a cluster implicitly.
4. Build the four existing application image targets with unique release tags,
   or accept explicitly supplied images from documented trusted sources, pinned
   by digest. Verify supplied image identity before deployment. For local builds,
   record image IDs and verify imported content matches; never overwrite/reuse a
   release tag. Keep build-engine selection explicit and independent of kubectl
   context selection. Do not accept arbitrary untrusted images. Apply the same
   trusted-source, digest-pinning or verified-local-import requirements to every
   workload and Job image, including PostgreSQL, MQTT and NGINX dependencies.
5. Deliver images to the cluster using the mechanism proven on the supported Kiri
   version. A successful host build is insufficient: verify images are available
   to Kubernetes. Do not silently fall back to stale tags or remote images.
6. Create only the designated project namespace and resources. Reject a namespace
   or existing resource whose ownership does not match this deployment, rather
   than adopting or overwriting unrelated workloads.
7. Provision isolated secrets/configuration, then deploy storage and dependencies.
   Wait for PostgreSQL bootstrap and the control/telemetry initialization Jobs
   before starting dependent applications. Follow current Accounts/Gateway startup
   initialization behavior rather than inventing unsupported initializer commands.
8. Apply application resources and wait with finite timeouts for meaningful
   readiness. Surface failed Jobs, image pulls, mounts and application startup
   errors with safe diagnostics. Return nonzero on incomplete deployment.
9. Print the selected context, namespace, image release, browser URL and an explicit
   foreground loopback port-forward command. Do not launch an untracked background
   forwarder or report the application reachable before access is established.

Repeated deployment must preserve data and credentials. Use deliberate,
release-specific initialization Job handling because Job pod templates are
immutable; never delete running Jobs blindly. Successful initialization is not
permission to overwrite an incompatible schema.

Commands shown in the eventual guide must be tested from the repository root.
The proposed default namespace is `devices-local`; browser access is
`http://localhost:5082/`, forwarding local port `5082` to NGINX port `5080`.
If the port is occupied, report it and require an explicit alternative instead
of terminating another process.

## Configuration and access

- Preserve existing application configuration keys and service DNS names where
  practical, including `simulator-api`, `instrumentation-api`, `accounts-api`,
  `gateway`, `postgres` and `mqtt`. Account for namespace-qualified DNS where needed.
- Put non-sensitive settings in ConfigMaps and credentials in Secrets, supplied
  from a dedicated protected Kubernetes configuration source. Require restrictive
  filesystem permissions, accounting for Windows ACLs on WSL mounts. Repository
  files must be Git-ignored; preflight must reject tracked or non-ignored credential
  inputs. Parse a documented data-only format without executing it, and provision
  Secrets without values in command-line arguments, shell history, generated output
  or diagnostics. Do not read Compose `.env` by default. Only an explicit
  `--auth0-env-file` option may parse its allow-listed Auth0 IDs, settings and
  client secrets plus `BUILDING_LIMIT`/`Map__TileUrl`; never source or execute
  the file. Do not import Compose database passwords, MQTT passwords, ingress
  credentials or data, and never modify the source `.env`. Never use `eval` or
  shell tracing; protect and clean any temporary files.
- Generate independent database, MQTT and ingress credentials once; retain them
  across redeployments. A password change must be coordinated with the existing
  database/broker, not merely replace a Secret and break persistent data access.
- Use a separate Auth0 development application/client configuration for this
  deployment where practical. Existing Auth0 settings/client secrets may only
  be imported through the explicit allow-list. Register the selected localhost
  origin, callback `/auth/callback` and logout callback `/auth/signed-out`
  manually. Never rewrite the Compose client's allowed URLs or provision a
  tenant implicitly.
- Preserve local Development cookie/callback behavior, CSRF, JWT validation,
  role/MFA checks, safe authentication logging and gateway ingress-secret checks.
  The ingress credential is not user authentication.
- Adapt the NGINX resolver to cluster DNS without hard-coding a particular
  cluster's DNS address. Preserve Host/forwarding-header handling, framing and
  referrer headers, and admission limits for both login and hosted MFA initiation.
  Set gateway ingress-admission mode only behind these working controls.
- Keep MQTT TLS, distinct control/telemetry users and topic ACLs. Issue or supply
  certificates covering the actual broker service name; mount only the public CA
  into application pods and never mount the CA private key into workloads.
- Use namespace-scoped least-privilege access and disable unnecessary service
  account token mounting. Define and test NetworkPolicies on the chosen Kiri
  configuration, including DNS, required Auth0 egress and internal calls; do not
  claim isolation merely because policy resources were accepted by the API.
- The Kiri overlay routes API HTTPS through a non-root Squid CONNECT proxy.
  The proxy permits only port 443 and the exact configured `Auth0__Domain`;
  applications have no direct external TCP/443 policy, and internal service
  names bypass the proxy. The proxy's IPv4 policy excludes common private,
  loopback, link-local and carrier-grade NAT ranges. The proxy image is
  allow-listed, digest-pinned, imported and verified with other dependencies.
  Squid checks the CONNECT hostname, not tunnelled TLS SNI or HTTP, and DNS
  remains separately allowed. Shared destination IPs, other cluster ranges,
  CNI/node behavior and privileged operators remain limitations. Live Kiri
  enforcement and authenticated Auth0 acceptance of this new path are pending;
  this is not protection for untrusted shared clusters.
- Define workload security contexts: non-root execution where supported, no
  privilege escalation, dropped Linux capabilities and runtime-default seccomp.
  Prefer read-only root filesystems with explicit writable mounts. Do not use
  privileged pods, host namespaces or direct host filesystem mounts. Validate
  image/volume compatibility and document narrowly scoped exceptions rather than
  silently weakening these controls.

Internal M2M HTTP remains a documented local-development limitation, not encrypted
transport. Kubernetes Secrets are not automatically encrypted at rest. Privileged
local or cluster access can expose credentials; this design is not for untrusted
shared clusters or remote access.

## State, startup and rollouts

- PostgreSQL needs separate Kubernetes storage and least-privilege runtime and
  initialization roles for `control`, `telemetry`, `accounts` and `gateway`.
  Reuse canonical schema scripts; do not maintain a second schema implementation.
- Persist PostgreSQL data, MQTT retained data and gateway Data Protection keys.
  Select and verify Kiri's StorageClass and retention behavior explicitly.
  Pod replacement must preserve these claims; cluster deletion may not.
- Run Building Control and Instrumentation with one replica and `Recreate`
  deployment strategy to avoid normal rolling-update overlap. This causes downtime
  and does not guarantee fencing during node/network failure, forced deletion or
  accidental scaling. Keep the owner lease protection and fail visibly on conflict.
- Start the remaining applications with one replica too. Do not introduce HPA or
  overlapping mixed-version gateway upgrades; session schema compatibility and
  encryption keys constrain upgrades and rollback.
- Define startup, liveness and readiness separately. Existing `/health/live`
  endpoints do not establish database/schema readiness; Accounts readiness is
  currently scoped to its revocation worker. Add focused health support where
  necessary, with no credentials or sensitive dependency details in responses.
- Broker failure must remain observable without unnecessarily blocking HTTP-only
  control/polling readiness; verify degraded operation and reconnect behavior.
- Ordinary shutdown must preserve PVCs and Secrets. Do not implement implicit
  reset, namespace deletion or volume deletion in `kubernetes-dev-start.sh`.
- Document coordinated database/key backups, broker-state recovery and compatible
  restore/rollback. Do not imply that changing an image tag reverses a schema
  migration. Unsupported schemas must fail without data loss.
- Simulator presence, lights and faults remain in memory and may reset on restart.
  Preserved telemetry must not be presented as proof of fresh runtime state.

## Compose isolation

Adding these files must not change Compose behavior. Specifically:

- Do not edit Compose manifests, its NGINX template or existing startup scripts
  to enable Kubernetes. Any unavoidable shared-image/application change needs
  explicit justification and regression validation for both deployment modes.
- Never invoke `docker compose down`, prune images/volumes, delete a cluster or
  stop unrelated processes from the deployment script.
- Do not reuse Compose database storage/passwords, gateway keys, MQTT passwords
  or retained data. The only permitted credential reuse is an explicit
  allow-listed import of Auth0 client settings/secrets via
  `--auth0-env-file`; the source is never modified. Do not connect both
  simulators to the same broker topics or database; separate ownership is
  essential.
- Use port `5082` by default rather than Compose's `5080`, and reject conflicts.
- Concurrent stacks remain optional and consume the same machine's CPU, memory
  and disk. Perform resource preflight and configure explicit resource requests
  and limits; do not resize Kiri or stop Compose automatically.

## Validation and acceptance

1. On a recorded Windows/WSL/Kiri version, build/load images, initialize a fresh
   deployment and reach all three sites through the loopback proxy on `5082`.
   Record exact tool versions, commands and results.
2. Validate manifests with Kustomize rendering and Kubernetes server-side dry-run;
   check shell syntax and use existing deployment-test conventions for focused
   script tests. Cover wrong context, missing secrets, failed dependency/Job,
   timeouts, resource ownership conflicts and repeat deployment without data loss.
   Include rejection cases for untrusted images, digest/import mismatches, tracked
   or non-ignored credential files, and unsafe credential-file permissions. Verify
   the effective workload security contexts, including documented exceptions.
3. Verify Auth0 login/logout, ordinary and privileged access, hosted MFA, CSRF,
   invalid Host/forwarding headers and both admission-limited start routes.
   A landing-page `200` and login `302` are not authenticated end-to-end evidence.
4. Verify building creation, editor save/activation and stale-revision handling;
   confirm HTTP telemetry, MQTT TLS/ACL behavior, broker outage and recovery.
5. Restart applications, PostgreSQL and MQTT independently. Verify saved designs,
   memberships, telemetry, retained messages and decryptable gateway sessions
   where applicable. Document expected in-memory state loss.
6. Redeploy a new release without overlapping normal control/ingestion owners;
   verify initializer failure prevents dependent startup and incompatible schemas
   are not reset. Exercise documented backup/restore on disposable data.
7. Verify only the intended proxy is forwarded and effective network policy allows
   required traffic while denying prohibited cross-workload access. Verify API
   pods cannot reach external TCP/443 directly, the Auth0 proxy accepts the
   configured hostname only, and internal services bypass it.
8. With an existing Compose stack, verify its files, credentials, data and current
   contexts are unchanged. Where resources permit, exercise both isolated stacks
   concurrently and confirm no port, MQTT or database cross-talk.
9. Run applicable build/tests for executable changes, plus deployment checks.
   Obtain independent code and security reviews; request UX review if implementation
   changes user-visible behavior. Publish failures and unperformed checks explicitly.

## Delivery status and remaining acceptance

The Kiri platform capabilities required for image import, local-path PVC
persistence, service DNS, restricted non-root/read-only pods, and effective
NetworkPolicy enforcement were verified independently on Kiri 0.3.0.
The portable base, Kiri overlay, Kubernetes-only configuration helpers,
`kubernetes-dev-start.sh`, deployment guide, and focused static/input checks
are implemented. Docker Compose behavior remains independently covered by its
existing layout tests and the added Dockerfile-default/SQL-parity checks.

Before the Auth0 proxy was added, the entrypoint completed a live application
deployment using explicitly allow-listed Compose Auth0 settings/client secrets
with independent Kubernetes database, MQTT and ingress credentials. All seven
deployments became ready and both schema Jobs succeeded. The loopback landing
page returned `200`, and the staged login route redirected to HTTPS Auth0
authorization with callback
`http://localhost:5082/auth/callback`. Compose remained accessible on port 5080.
Never reuse Compose infrastructure credentials or placeholder Auth0 values.
The current proxy configuration adds an eighth deployment, `auth0-proxy`; its
rollout, NetworkPolicy enforcement and API-to-Auth0 path have not been verified
on a live Kiri cluster.
The following work remains before treating this as an authenticated, end-to-end
application deployment:

1. Confirm the selected Auth0 callback/logout/web-origin URLs are registered
   manually, then validate login/logout, ordinary and privileged access,
   hosted MFA, CSRF, invalid Host/forwarding headers, and rate-limited start
   routes.
2. Verify building creation, editor save/activation and stale-revision
   handling; confirm HTTP telemetry, MQTT TLS/ACL behavior, broker outage and
   recovery.
3. Restart applications, PostgreSQL and MQTT independently; verify saved
   designs, memberships, telemetry, retained messages, gateway-key recovery,
   and expected in-memory state loss.
4. Exercise compatible backup/restore and schema-change rollback on disposable
   application data. Confirm an initializer failure blocks dependent startup.
5. Exercise authenticated application workflows in both isolated stacks
   concurrently and confirm no database, MQTT or session cross-talk; landing
   pages on ports 5080 and 5082 alone do not establish this.
6. Complete independent reviews and report any failed or unperformed checks.

Do not add another cluster overlay until its storage, image delivery, ingress,
secret handling, and network-policy behavior are independently validated.

## Related documentation

- [Project plan](plan.md)
- [Compose development specification](development-environment-spec.md)
- [Current development environment](../technical/development-environment.md)
- [Accounts and gateway](../technical/accounts-and-gateway.md)
- [Building Control](../technical/building-control.md)
- [Lighting Instrumentation](../technical/building-instrumentation.md)
- [Production IoT proposal](../infrastructure/production-iot-architecture.md) -
  separate future scope; some historical baseline statements predate current auth.

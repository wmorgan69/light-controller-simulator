# Isolated Kiri development deployment

This is an optional Kiri/Kubernetes counterpart to the local Docker Compose
stack. It is not a production deployment, and it does not replace or manage
Compose. The manifests use a portable Kustomize base with a Kiri overlay.
Everything is isolated in the `devices-local` namespace, with separate
credentials and persistent volumes.

The deployment entrypoint is `deploy/kubernetes-dev-start.sh`, named alongside
`deploy/docker-dev-start.sh`. Manifests and Kubernetes-only helpers remain
under `deploy/kubernetes/`.

## Requirements and verified target

- Linux or WSL with Bash, `git`, Python 3, OpenSSL, and standard GNU utilities.
- Docker CLI connected to the Kiri engine, plus `kubectl` (or its explicit
  Windows executable path when running from WSL).
- Kiri with a running single-node cluster, context `kiri`, Kubernetes
  `v1.37.1+k3s1`, the `local-path` StorageClass, and NetworkPolicy support.
- A private Kubernetes configuration for the Kiri cluster. Kiri on Windows
  keeps its kubeconfig inside its engine; it does not automatically create a
  safe Windows user kubeconfig. Do not use or overwrite a general-purpose
  `~/.kube/config`. Obtain a protected copy from
  `kiri-k8s:/etc/rancher/k3s/k3s.yaml`, name its context `kiri`, and keep the
  working copy on the WSL/Linux filesystem with mode `600`. The script requires
  an explicit `--kubeconfig` and validates the API endpoint before making
  changes.
- A free loopback port (default `5082`) and sufficient CPU, memory, and disk
  headroom. The script checks requested CPU/memory capacity, but not free disk;
  verify host/containerd storage capacity before building or provisioning PVCs.

Start the Kiri cluster manually with the installed Kiri CLI (`kiri k8s start`)
when it is not already running. The deployment entrypoint never starts, resets,
or replaces the cluster. Kiri-specific kubeconfig access must be prepared and
tested separately before starting an application deployment.

Kiri's `local-path` StorageClass has a `Delete` reclaim policy. Deleting the
namespace or its PVCs can delete the associated application data. This
entrypoint has no reset, namespace-delete, volume-delete, or prune operation.
Back up PostgreSQL data and gateway keys together before any manual cleanup.

## Prepare independent configuration

Run commands from the repository root in WSL/Linux. The helper does not read
Compose files by default. An explicit `--auth0-env-file .env` opt-in imports
only the allow-listed Auth0 settings/client secrets, `BUILDING_LIMIT`,
`Map__TileUrl`, and the public `MAPTILER_API_KEY`; it never sources or evaluates the file. `.secrets` is never
read. The helper always generates fresh Kubernetes-only PostgreSQL, MQTT, and
gateway-ingress credentials and never imports those Compose credentials or
data.

Create a private working directory and generate independent database, MQTT,
and gateway-ingress credentials. The opt-in helper imports Auth0 client
secrets from the explicitly named source only when present and prompts without
echo for any missing ones. It refuses to overwrite existing files and never
prints secret values. For a Windows checkout accessed through WSL, the
`/mnt/c` source commonly reports mode `777`; do not change its permissions or
weaken the guard. Make a short-lived mode-`600` copy on the Linux filesystem
and import that copy:

```bash
(
  set -euo pipefail
  [[ "$HOME" == /* ]]
  umask 077
  mkdir -p "$HOME/.config/devices-kubernetes"
  chmod 700 "$HOME/.config/devices-kubernetes"

  source_copy_dir=""
  remove_source_copy() {
    if [[ -n "$source_copy_dir" && -d "$source_copy_dir" ]]; then
      rm -f -- "$source_copy_dir/auth0-source.env" &&
        rmdir "$source_copy_dir" ||
        return 1
    fi
    source_copy_dir=""
  }
  cleanup_source_copy() {
    local status=$?
    trap - EXIT
    trap '' HUP INT TERM
    if ! remove_source_copy && (( status == 0 )); then
      status=1
    fi
    exit "$status"
  }
  trap cleanup_source_copy EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM

  source_copy_dir="$(mktemp -d "$HOME/.config/devices-kubernetes/auth0-import.XXXXXXXX")"
  [[ -n "$source_copy_dir" && -d "$source_copy_dir" ]]
  chmod 700 "$source_copy_dir"
  install -m 600 -- "$PWD/.env" "$source_copy_dir/auth0-source.env"
  bash deploy/kubernetes/init-secrets.sh \
    "$HOME/.config/devices-kubernetes/secrets.env" \
    --auth0-env-file "$source_copy_dir/auth0-source.env"
  remove_source_copy
  trap - EXIT HUP INT TERM
  bash deploy/kubernetes/init-mqtt-tls.sh \
    "$HOME/.config/devices-kubernetes/mqtt-tls"
)
```

The short-lived subshell enables fail-fast behavior and traps normal exit,
hangup, interrupt and termination to remove the source copy. A failed Auth0
import or failed cleanup stops the sequence before MQTT setup; cleanup failure
returns a nonzero status.

On native Linux, a user-owned root `.env` already set to mode `400` or `600`
may be passed directly instead. The helper accepts only an explicit `.env` or
`auth0-source.env` path outside the repository; within the repository, only the
ignored root `.env` is accepted. It never changes the source file.

The opt-in parser accepts only the Auth0 domain/audience/client IDs,
management audience, database connection, administrator and building creator
role IDs, five Auth0 client secrets, `BUILDING_LIMIT`, `Map__TileUrl`, and `MAPTILER_API_KEY`. It
ignores all other keys, including every Compose database password, MQTT
password, and ingress secret. For an explicit repository-root `.env` source,
the file must be user-owned, mode `400` or `600`, and Git-ignored. Shell
interpolation and unsupported quoting are rejected without printing values.
It writes a mode-`600` `secrets.env` with fresh Kubernetes-only infrastructure credentials
and allow-listed Auth0 client secrets, plus a sibling non-secret `settings.env`.
If `settings.env` already exists, it is preserved only when identical to the
derived allow-list; conflicts fail without overwriting either file. The source
`.env` is never modified.
The default OpenStreetMap tile URL uses built-in attribution. If you configure a
custom tile URL, add non-empty `Map__AttributionText` and HTTPS
`Map__AttributionUrl` values to `settings.env` manually; these attribution
values are not imported from `.env`. Preflight rejects a custom tile URL without
valid attribution when MapTiler is not configured.

Optionally set `MAPTILER_API_KEY` in `settings.env` to a public browser key
restricted to your application origins. It is stored as non-secret configuration
and exposed in `/map/config` and browser tile requests; never use a privileged
credential. A nonblank key overrides the custom tile URL and attribution settings
and enables MapTiler Road/Satellite layers. An empty or absent key preserves
OpenStreetMap or the configured custom provider. See the
[map provider guide](../../docs/technical/development-environment.md#map-tile-provider)
for privacy, attribution and free-tier limitations.

Without the explicit flag, the helper does not read `.env` and prompts for
Auth0 client secrets without echoing them. In that case, make a private copy of
`settings.env.example` and fill in the non-secret settings manually. Keep all
browser URLs on the local forwarded origin
(`http://localhost:5082`): register
`http://localhost:5082/auth/callback` as a callback,
`http://localhost:5082/auth/signed-out` as a logout URL, and
`http://localhost:5082` as a web origin in the Auth0 application. If a
different browser port is selected, update these Auth0 URLs to match it.
Do not change Auth0 allowed URLs automatically; registration for port `5082`
must be completed manually. If required Auth0 settings/secrets are unavailable,
stop here; do not substitute dummy values.

For the manual-settings path, copy the settings template without overwriting an
existing file:

```bash
cp -n deploy/kubernetes/settings.env.example \
  "$HOME/.config/devices-kubernetes/settings.env"
```

The explicit import path above creates its sibling `settings.env`
automatically, so this copy is unnecessary in that case.

The broker stays non-root with a read-only root filesystem. Its initialization
container uses memory-backed temporary storage for password hashing and copies
the ACL into a regular protected runtime file; Mosquitto rejects the projected
ConfigMap ACL symlink. The TLS Secret projects `tls.crt` and `tls.key` as the
`broker.crt` and `broker.key` filenames referenced by its configuration.

Copy the pinned image template and replace every example digest with a verified
digest for the allow-listed repository and tag:

```bash
cp -n deploy/kubernetes/images.env.example \
  "$HOME/.config/devices-kubernetes/images.env"
chmod 600 "$HOME/.config/devices-kubernetes/"*.env
```

The Kubernetes entrypoint rejects unpinned references and passes the pinned
Node.js, .NET SDK/runtime, and NGINX references as Docker build arguments. The
Dockerfile's mutable defaults are retained for existing Docker Compose
compatibility; direct Docker builds outside this entrypoint do not inherit the
Kubernetes digest-pinning guarantee.
The same file must include the digest-pinned Canonical
`ubuntu/squid:6.6-24.04_beta` image (`SQUID_IMAGE`); the entrypoint checks its
repository and digest, imports it under a unique release tag, and verifies the
running image content just like the other dependencies.
The source worktree must be clean before deployment. The entrypoint builds
images and renders Kubernetes resources from a private archive of `HEAD`, so
their contents correspond to the same committed revision; staged, unstaged, and
untracked changes are rejected before contacting Kiri or Docker.

Provide a valid private Kiri kubeconfig at
`$HOME/.config/devices-kubernetes/kubeconfig` with mode `600`; do not display
its contents in a terminal or commit it. The kubeconfig context must be named
`kiri` and point to `https://127.0.0.1:6443`.

## Start and access

From WSL/Linux, choose the Docker build context explicitly. For a Windows
installation whose WSL environment exposes only the Windows executables, pass
their explicit paths with `--docker-bin` and `--kubectl-bin`:

```bash
bash deploy/kubernetes-dev-start.sh \
  --target kiri \
  --context kiri \
  --namespace devices-local \
  --kubeconfig "$HOME/.config/devices-kubernetes/kubeconfig" \
  --build-context kiri \
  --secrets-file "$HOME/.config/devices-kubernetes/secrets.env" \
  --settings-file "$HOME/.config/devices-kubernetes/settings.env" \
  --images-file "$HOME/.config/devices-kubernetes/images.env" \
  --mqtt-cert "$HOME/.config/devices-kubernetes/mqtt-tls/broker.crt" \
  --mqtt-key "$HOME/.config/devices-kubernetes/mqtt-tls/broker.key" \
  --mqtt-ca "$HOME/.config/devices-kubernetes/mqtt-tls/ca.crt"
```

The script fails closed on a non-Kiri context, foreign namespace/resources,
untrusted or unpinned dependency images, unsafe input files, digest mismatch,
insufficient capacity, failed image import, failed schema Jobs, or readiness
timeouts. It performs a server-side dry-run before deployment, imports local
images into Kiri's containerd and checks their content IDs, applies default
deny and application-specific NetworkPolicies before workloads, initializes
schemas before APIs, and retains failed resources for diagnosis. It never switches
contexts, touches other namespaces, changes Compose, or starts a port-forward.

The four API workloads use `HTTPS_PROXY=http://auth0-proxy:3128`; `NO_PROXY`
keeps local service names, cluster service DNS and loopback direct. Their
NetworkPolicies allow the proxy port, not direct external TCP/443. A separate
non-root Squid pod accepts only CONNECT to port 443 for the exact configured
`Auth0__Domain` (case-insensitive DNS comparison), denying all other proxy
requests. Set that public value to a lowercase DNS hostname without scheme,
port, wildcard or trailing dot; the authority and management audience must
match it. Changes to the domain restart the proxy and API pods. The proxy
alone has IPv4 TCP/443 egress, excluding common private, loopback, link-local
and carrier-grade NAT ranges. DNS and existing internal service rules remain
separate. Browser-to-Auth0 and browser-to-map-provider traffic is not proxied.

Squid checks the CONNECT hostname, not the encrypted TLS SNI or HTTP requests
inside the tunnel. A compromised client could use another virtual host at an
allowed destination IP; DNS is also allowed separately. Standard NetworkPolicy
does not identify hostnames, and CNI behavior, node traffic, non-RFC1918 cluster
ranges and privileged cluster users remain limitations. This is local
development defense in depth, not isolation for untrusted shared clusters.
The new proxy path and deny rules still require live Kiri enforcement and
authenticated Auth0 validation; a TCP readiness probe does not establish either.
NetworkPolicies are additive: the entrypoint rejects unexpected policies in
`devices-local`, but cannot prevent later privileged changes. It checks for the
NetworkPolicy API, not actual enforcement on each deployment; independently
verify enforcement after any cluster or CNI change. The restrictive policies are
installed before application updates; an upgrade interrupted before those updates
can temporarily leave existing applications unable to reach Auth0.
After applying policies, the script compares their live specifications with the
rendered specifications and stops on drift. It does not repair drift or stop
already-running workloads; a pre-existing permissive rule can remain effective
until an operator safely corrects it.

To check input paths, file permissions, required settings, pinned-image
references, and MQTT certificate/key consistency without querying or changing
Kubernetes, add `--validate-inputs-only` to the command. This requires all
configuration files but does not require Docker or kubectl to be available.

After a successful deployment it prints a foreground `kubectl` port-forward
command bound to `127.0.0.1` only. Run that command in another terminal, then
open `http://localhost:5082/`. Stop the forwarding process with Ctrl+C; this
does not stop workloads or delete data. The port-forward is intentionally not
started in the background. The browser uses the same workspace as the Compose
deployment: [current UX references](../../docs/ux/README.md) describe the wide
desktop split view, editor room-resize interaction and their narrower-screen
behavior. **Create building and open editor** opens the new building's editor;
dashboard-launched URLs include `returnTo=dashboard`, so **Exit editor** returns
to the dashboard with the building selected. The [chaptered demos](../../docs/demo.html)
use the isolated test-OIDC stack, not an authenticated Kiri/Auth0 validation.

Before the Auth0 proxy was added, the Kiri API and containerd image import path,
local-path PVC persistence, service DNS, read-only/non-root pods, and
NetworkPolicy enforcement were validated independently on Kiri 0.3.0. The
entrypoint also completed a live application deployment with explicitly
imported Auth0 settings, independent infrastructure credentials and broker
TLS. All seven deployments became ready and both schema Jobs succeeded. The
loopback-forwarded landing page returned `200`; the staged login route returned
an HTTPS Auth0 authorization redirect with callback
`http://localhost:5082/auth/callback`. Compose remained accessible on port 5080.
These are startup and unauthenticated access checks, not a complete authenticated
browser test: Auth0 acceptance of the registered URLs, login completion, MFA,
application workflows and recovery remain unverified.
The current proxy configuration adds an eighth deployment, `auth0-proxy`; its
rollout, NetworkPolicy enforcement and API-to-Auth0 path have not been verified
on a live Kiri cluster.

## Inspect and recover

Always pass the kubeconfig, context, and namespace explicitly:

```bash
kubectl --kubeconfig "$HOME/.config/devices-kubernetes/kubeconfig" \
  --context kiri --namespace devices-local get pods,services,pvc,jobs,networkpolicy
kubectl --kubeconfig "$HOME/.config/devices-kubernetes/kubeconfig" \
  --context kiri --namespace devices-local describe pods
```

Use the Kubernetes events and pod status first. Avoid copying secret-bearing
environment output or logs into issue reports. Redeploy by rerunning the same
entrypoint with the same protected credential/configuration files; it builds
unique image tags, preserves existing owned credentials and volumes, and
refuses to adopt resources without the expected ownership label. Failed schema
Jobs prevent dependent API startup and are retained for diagnosis.

Simulator presence/fault state is in memory and may reset on restart. Database
designs, accounts, telemetry, retained broker state, and gateway encryption
keys have different persistence and recovery requirements. A PostgreSQL restore
must be coordinated with the persistent gateway keys to preserve decryptable
sessions. Do not remove a PVC, namespace, or cluster to troubleshoot; the Kiri
StorageClass can permanently delete its data.

See the [deployment specification](../../docs/plans/kubernetes-deployment-spec.md)
for architecture, isolation, and acceptance criteria, and the
[development environment guide](../../docs/technical/development-environment.md)
for the separate Compose deployment.

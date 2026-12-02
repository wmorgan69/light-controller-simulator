# Scaling and availability plan

**Status: proposed.** This plan describes future work, not capabilities
provided by the current deployment. It covers local Docker Compose scale
testing and the prerequisites for production scaling and availability. It does
not authorize overlapping Building Control instances or imply that local
Compose or the local Kubernetes deployment is production-ready.

## Purpose and baseline

Scale the gateway, APIs and ingestion independently without sacrificing
authorization, state consistency, telemetry correctness or recovery. A load
balancer alone cannot make stateful services safe to replicate.

Today the [Compose stack](../../deploy/docker/compose.yaml) has one NGINX
ingress, gateway, each API, PostgreSQL and MQTT broker. Only PostgreSQL has a
Compose health check; startup dependencies are not continuous health
monitoring. NGINX is a loopback-only development ingress, not a production
perimeter. Compose on one host can exercise replicas, but cannot survive loss
of that host. The watch-based development overlay also shares build artifacts;
use release images for replica validation.

Building Control retains runtime presence, faults and lights in process memory.
Its session-level PostgreSQL advisory lease per building prevents overlapping
owners; lease connection loss stops the application. This is fail-stop
protection, not distributed fencing or high availability. Each building uses
an unpooled, session-affine lease connection. Instrumentation runs both HTTP
polling and MQTT subscription in each process; extra instances can duplicate
ingestion. Gateway sessions are stored in PostgreSQL and its Data Protection
keys use a Compose volume; multi-replica sharing and recovery still require
validation. Accounts and Gateway initialize schemas on startup.

Control and Instrumentation each default to a 10-building capacity limit.
Instrumentation already has observation-based stale/offline behavior; a new
heartbeat protocol must not be assumed to exist. See the [production
architecture](../infrastructure/production-iot-architecture.md#data-and-scaling-prerequisites),
[Instrumentation guide](../technical/building-instrumentation.md#state-and-offline-semantics),
and [development environment guide](../technical/development-environment.md).

## Target architecture

The following is a proposed end state, not the current topology. Service
replicas are enabled only after the corresponding phases and gates below.
Building owners may be partitioned or replaced by another fenced design; the
specific model is an open decision.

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
  Browser("Browser") --> Edge("Load balancer<br/>TLS and health routing")
  Edge --> Gateway("Gateway replicas<br/>shared protected keys")
  Gateway --> Accounts("Accounts replicas")
  Gateway --> Control("Fenced Control owners<br/>or partitions")
  Gateway --> Reads("Instrumentation<br/>read replicas")
  Control --> Broker("MQTT broker")
  Control --> DB[("Durable shared state<br/>PostgreSQL")]
  Broker --> Ingest("Coordinated<br/>ingestion workers")
  Control -->|snapshot polling| Ingest
  Ingest --> DB
  Reads --> DB
  Gateway --> DB
  Accounts --> DB
  classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
```

Keep the current authentication, authorization, MFA, CSRF and session-fencing
boundaries. TLS, trusted proxy configuration, network isolation and secret
management must be designed for the selected production platform; the
development ingress credential is not a production security boundary.

## Delivery phases

### 1. Targets and measurements

Agree workload and failure assumptions: building/controller counts, request and
telemetry rates, expected bursts, latency and availability objectives,
recovery time and data-loss objectives, budget, and fault domains. Measure the
current single-instance system under representative load. Include database
connections for pools, migrations, workers and one lease per Control building.
Set `BuildingControl:MaxBuildings` and `Telemetry:MaxBuildings` consistently
for the intended catalog, and validate their resource costs.

**Gate:** Record the workload, baseline, bottlenecks and numerical targets
before choosing replica counts or autoscaling thresholds.

### 2. Health, readiness and recovery

- Define liveness as process progress and readiness as ability to serve the
  intended traffic safely. Use bounded checks and explicit degraded states;
  do not restart every healthy process during a shared dependency outage.
- Inventory existing endpoints: Control and Instrumentation expose
  `/health/live`; Accounts exposes `/health/live` and `/health/ready`, the
  latter including revocation-worker health. Define any missing gateway and
  service readiness checks and dependency policy before using them for routing.
- Add appropriate container/orchestrator health checks, startup grace periods,
  timeouts and graceful draining. Compose health status alone does not restart
  an unhealthy running container; define a tested recovery mechanism.
- Instrument request errors and latency, readiness, lease loss, connection
  usage, ingestion lag, broker connectivity and worker failures; establish
  actionable alerts without logging secrets or sensitive payloads.

**Gate:** Failure-injection tests distinguish startup, unready, live and
recovered states; unready instances receive no new traffic and shared outages
do not cause restart storms.

### 3. Gateway, edge and Accounts replicas

First use release-image Compose replicas as a single-host test. Configure the
load balancer to discover changing gateway endpoints, check readiness and drain
connections; verify its actual DNS refresh and upstream behavior rather than
assuming service-name resolution provides health-aware balancing. Preserve
one browser origin and the gateway's routing and security headers.

Share durable, access-controlled Data Protection keys across gateways, protect
them at rest, retain the same application identity and validate key rotation,
backup/restore and compatible versions alongside PostgreSQL session data.
Check all gateway-to-API routes, not only traffic entering NGINX. Validate
Accounts provisioning, revocation and maintenance workers under concurrency;
coordinate schema initialization and migrations before enabling overlapping
replicas or rolling versions.

**Gate:** With multiple replicas, exercise sign-in/callback, MFA, session
continuity, sign-out and revocation across different instances. Remove and
replace a replica while traffic flows; prove routing excludes unready
instances, workers do not cause duplicate effects, and rollback remains safe.
Do not treat sticky sessions as correctness or failover.

### 4. Instrumentation ingestion and reads

Separate ingestion from read-serving APIs or explicitly coordinate a single
ingestion owner. For scalable workers, select and provision an appropriate
durable queue or stream and define ownership, retry, ordering, deduplication
and idempotency across MQTT and HTTP snapshots. Preserve current HTTP fallback,
snapshot reconciliation and stale/last-observed semantics. Make data needed
by read replicas shared and consistently accessible; do not assume a shared
database alone makes current in-memory registries consistent.

**Gate:** Duplicate, delayed and reordered messages, reconnects, worker
restarts and overlapping instances do not duplicate events, regress state or
remove valid controllers. Dashboard reads remain correct across replicas and
degraded transport states.

### 5. Building Control ownership and failover

Retain one Control instance until a separately reviewed runtime design defines
durable authoritative command and observed state, concurrent mutations,
publication, design activation, recovery and conflict handling. Choose either
building-partitioned ownership with fencing or another design that prevents a
former owner from writing after takeover. Define safe handoff, lease loss and
recovery; the existing advisory lock and sticky sessions are insufficient.
Ensure the lease connection path retains PostgreSQL backend session affinity;
transaction pooling cannot be assumed safe.

**Gate:** Concurrent mutations, failed owners, database/network partitions,
restarts and rolling replacement preserve the chosen invariants. Demonstrate
that a stale owner cannot commit or publish conflicting state after takeover.
Only then enable the validated Control replica/partition configuration.

### 6. Device presence and heartbeats

Decide whether an explicit heartbeat is needed for simulated controllers,
future physical devices, or both. First assess existing telemetry,
`LastSeen` and `Telemetry:StaleAfterSeconds` behavior. Specify the producer,
authenticated transport, cadence, timeout, clock and ordering assumptions,
reconnect handling and effect on offline/last-observed displays. A heartbeat
must not imply that a command succeeded or a physical device is operating as
desired. Device presence is distinct from service liveness and readiness.

**Gate:** Tests cover missed, delayed and duplicate observations, disconnection
and recovery without falsely reporting live or confirmed device state.
Physical-device integration requires a separate protocol and security design.

### 7. Production availability and autoscaling

Select an orchestrator or managed platform and deploy across independent
failure domains. Plan highly available database and broker services, durable
storage, connection budgets, backups and tested restores, secrets, TLS,
compatible schema migrations and rollback. Validate broker delivery and
recovery guarantees rather than assuming clustering supplies them. A second
container on the same host is not host or zone resilience.

Set per-tier minimum/maximum replicas and scaling signals from measured load
and backlog only after the previous safety gates pass. Include cooldown,
capacity limits, drain and rollout policies. Do not send authorization,
revocation or session-fencing decisions to potentially lagging read replicas.
Add caching only if measurements justify it and never as authoritative state.

**Gate:** Demonstrate the agreed latency, throughput, availability and
recovery objectives with load tests and host/zone, database, broker and
dependency failure exercises. Verify backup restoration and rollback, and
record actual results against the targets.

## Open decisions

- Target platform, regions/failure domains, budget and numerical service
  objectives; local Compose scale tests do not decide production hosting.
- Control state model, partition routing, fencing mechanism and failover
  semantics, including what state can be lost during outages.
- Ingestion transport, ownership and delivery guarantees, and whether explicit
  heartbeats are necessary.
- Readiness dependencies and degraded-mode policy for each API and the gateway.
- Migration ownership, database/broker high availability, key protection,
  retention, backups and operational responsibility.

Review these decisions and phase gates against the [production IoT
architecture proposal](../infrastructure/production-iot-architecture.md)
and the [local Kubernetes specification](kubernetes-deployment-spec.md).

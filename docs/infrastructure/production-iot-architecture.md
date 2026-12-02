# Proposed production infrastructure for real IoT

## Table of contents

- [Proposal and shared requirements](#proposal-and-shared-requirements)
  - [Current implementation](#current-implementation)
  - [Building configuration and device state](#building-configuration-and-device-state)
  - [User accounts and sign-in](#user-accounts-and-sign-in)
  - [Data and scaling prerequisites](#data-and-scaling-prerequisites)
  - [Scaling approach](#scaling-approach)
  - [Production readiness and open decisions](#production-readiness-and-open-decisions)
- [AWS](#aws)
  - [Status and recommendation](#status-and-recommendation)
  - [Proposed architecture](#proposed-architecture)
  - [Network and security](#network-and-security)
  - [Identity options: Auth0 or Amazon Cognito](#identity-options-auth0-or-amazon-cognito)
  - [AWS IoT integration](#aws-iot-integration)
  - [Data and scaling](#data-and-scaling)
  - [Delivery and operations](#delivery-and-operations)
  - [AWS references](#aws-references)
- [Azure](#azure)
  - [Azure architecture](#azure-architecture)
  - [Azure network and security](#azure-network-and-security)
  - [Azure IoT and data](#azure-iot-and-data)
  - [Azure scaling and operations](#azure-scaling-and-operations)
  - [Azure references](#azure-references)

## Proposal and shared requirements

**Status:** Auth0 sign-in, the browser gateway, Accounts, JWT-protected APIs, multi-building access and the dashboard are implemented. The AWS and Azure infrastructure below, physical-device integration, separate ingestion worker and horizontally scalable device runtime remain **production proposals**, not delivered cloud deployments. Authentication does not make the supplied development deployment production-ready.

### Current implementation

The current application has one browser origin, not two independently exposed web applications. Local Compose publishes NGINX on loopback port `5080`; it forwards to the gateway BFF, which serves the shell and both microsites and proxies the three private APIs. Port `5081` is retired.

| Area | Implemented behavior |
|---|---|
| Browser applications | Signed-out landing page; signed-in multi-building dashboard, optional coordinates and map, sharing/access management; Building Control at `/building-control/` and Lighting Instrumentation at `/instrumentation/`. The gateway hosts their built assets. |
| Identity and accounts | Auth0 Universal Login, authorization code with PKCE and hosted MFA; invite-only Accounts profiles, provider identity links, administrative invitations, enable/disable, account audit and revocation outbox. |
| Browser security | Gateway OIDC, HttpOnly cookie and encrypted PostgreSQL session tickets; access/refresh tokens stay server-side. CSRF, safe return paths, session binding and bounded sign-in admission are implemented. |
| API authorization | Accounts, Building Control and Instrumentation independently validate JWTs and endpoint policies. Explicit health endpoints and Development OpenAPI documents are exceptions, not public application-data APIs. |
| Building access | Local viewer, operator, editor and owner memberships, building invitations, revision-checked design editing and activation. Privileged editor/owner mutations require verified MFA; authorized editor reads and local drafts do not. |
| Service identities | Dedicated Auth0 M2M clients for Instrumentation polling (`simulator:read`), internal account provisioning (`accounts:invite`) and gateway session revocation (`sessions:revoke`). |
| Persistence and messaging | PostgreSQL `control`, `telemetry`, `accounts` and `gateway` schemas with scoped identities; local Compose MQTT is enabled with TLS, separate credentials and topic ACLs. Runtime device simulation remains in memory. |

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
  Browser("Browser") -->|"Local NGINX :5080"| Gateway("Gateway BFF<br/>Shell and two microsites<br/>Server-side sessions and API proxy")
  Gateway <-->|"OIDC / PKCE"| Auth0("Auth0<br/>User credentials and MFA")
  Gateway -->|"Server-held JWT"| Accounts("Accounts API<br/>Profiles, identities, audit, revocation")
  Gateway -->|"Server-held JWT"| Control("Building Control API<br/>Designs, membership, simulated runtime")
  Gateway -->|"Server-held JWT"| Instrumentation("Instrumentation API<br/>Telemetry and status")
  Accounts -->|"Provider administration"| Auth0
  Instrumentation -.->|"Restricted M2M polling"| Control
  Control <-->|"MQTT over TLS"| Broker("Local MQTT broker")
  Broker -->|"Telemetry subscription"| Instrumentation
  Gateway --> Database("PostgreSQL<br/>gateway / accounts / control / telemetry")
  Accounts --> Database
  Control --> Database
  Instrumentation --> Database
  classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
```

This diagram summarizes current ownership, not production network hardening. Browser OIDC redirects also visit Auth0; the gateway exchanges codes and holds tokens. Internal provisioning and revocation use separate machine-authorized routes, omitted above for clarity. See [Accounts and gateway](../technical/accounts-and-gateway.md), [SPA composition](../technical/spa-shell.md), [Building Control](../technical/building-control.md) and [the development topology](../technical/development-environment.md#deployed-compose-services) for the implemented contracts.

### Building configuration and device state

Building identities, per-building membership, persisted designs and simulated controller/device identities already exist. The production product must map those designs to real controllers, rooms, sensors and lights, with verified physical-device onboarding and ownership. Keep desired configuration and commands distinct from device-reported state; a successful cloud request or publication must not be presented as confirmed physical execution. Show pending, acknowledged, failed, stale and offline states based on real observations.

Determine the required protocols, device connectivity and provisioning model, event ordering and deduplication, organization/device isolation, telemetry retention, fleet size, and whether existing building gateways or direct device connections are needed before choosing the final integration architecture. If commands are enabled, require explicit authorization, acknowledgement, idempotency, expiry and replay protection; define device-side safety and operation during cloud or network outages. The current simulated-device connector and MQTT contracts are not physical-device integrations.

### User accounts and sign-in

**Auth0 is the implemented identity provider on either cloud.** The gateway starts sign-in at `GET /auth/login`, completes OIDC at `/auth/callback`, synchronizes an eligible linked account through Accounts and establishes a server-side session. It forwards access tokens to the APIs; JavaScript receives neither access nor refresh tokens. Signing in to an arbitrary Auth0 identity does not automatically create an application account.

- **Provider-neutral local identity:** `accounts.user_account` owns the local UUID/profile/status; `accounts.user_identity` links it by token `issuer` and `subject`, not an `auth0_subject` column. This supports a future provider migration without changing building ownership IDs, but does not make all provider integrations interchangeable.
- **Authorization:** token permissions and database-backed building membership are separate server-side gates. Auth0 Actions provide the trusted local account-ID and MFA access-token claims. Keep credentials, global provider permissions and local building roles in their respective owners; do not move building membership into the identity provider.
- **MFA and sessions:** hosted verification preserves drafts and requires an explicit retry of the protected mutation. API authorization uses validated access-token evidence, not an ID token, a popup completion message or a browser flag. The current Auth0 MFA Action denies gateway refresh grants, so an eight-hour sliding cookie lifetime does not guarantee uninterrupted access; failed refresh requires sign-in again.
- **Provisioning and revocation:** account invitations/disable operations use Auth0 administration APIs. Building invitations remain a separate Building Control workflow. Disable queues durable provider/session revocation; the gateway caches account-status checks for 60 seconds, so revocation is not an instantaneous distributed guarantee.
- **Audit:** account and append-only control audit records exist, with bounded 90-day retention maintenance. Production audit export, coverage of physical-device commands, privacy/deletion policies and compliance retention still need decisions.
- **Remaining product scope:** organization-level tenancy, physical-device ownership, broader enterprise federation requirements and a full account lifecycle need design/validation. Open self-service sign-up is [a separate proposal](../plans/self-service-signup-spec.md), not the current invite-only behavior.

Keep the existing authentication, CSRF, account-status, session-binding and API checks when replacing ingress or hosting. Configure production HTTPS, exact callback/logout origins, trusted hosts/proxies, abuse controls, secret rotation and key storage explicitly. The development NGINX ingress credential and HTTP internal service links are not a production perimeter. WAF and load balancers do not replace application authorization.

The [Accounts and gateway guide](../technical/accounts-and-gateway.md#identity-and-mfa-claims) documents actual claims, configuration and limitations; the [accounts specification](../plans/accounts-and-sign-in-spec.md) and [multi-building specification](../plans/multi-building-dashboard-spec.md) describe the implemented feature boundaries.

### Data and scaling prerequisites

PostgreSQL already stores designs, telemetry, account/identity/audit records and gateway sessions in four separately owned schemas. Building design saves have revision checks, but runtime presence, faults and lights remain in process memory. Building Control holds a PostgreSQL advisory owner lease per building and stops on lease-connection failure; this is fail-stop single-instance protection, not distributed fencing or high availability. Do not run overlapping Control replicas or assume that a rolling deployment is safe.

Current runtime capacity is explicitly bounded: `BuildingControl:MaxBuildings` and `Telemetry:MaxBuildings` both default to **10**. Control rejects startup when the stored catalog exceeds its limit; Instrumentation refuses to create another per-building telemetry store at its limit. Size both settings for the intended catalog and load-test them together. Each Control building also holds **one long-lived, unpooled lease connection**, in addition to normal query pools, workers and migration connections. Include these reserved connections in the database budget; increasing a pool limit or adding RDS Proxy does not remove them.

The advisory lease is session-bound. Do not assume transaction pooling preserves its backend/session ownership: validate a session-affine proxy path or connect Control directly to the database writer. The cloud diagrams omit this detailed lease route. Validate the actual application connection path before enabling RDS Proxy or PgBouncer; pooling is not a substitute for the owner lease or runtime redesign.

Before horizontal scaling or rolling replacement, define authoritative ownership of command state and last-observed device state, with transactional writes, conflict handling and safe recovery. Physical devices remain the source of their reported behavior; persisted observations must not be mistaken for live confirmation. A durable shared state model or building-partitioned owners need explicit failover/fencing. Prove that reads, mutations, message publication and design activation remain consistent under concurrent requests, task replacement and zone failure. Sticky sessions are not a correctness or failover strategy.

The stores have separate runtime/migration identities; production still needs controlled compatible migrations, verified imports where needed, and tested backup/restore and rollback. Accounts and gateway currently initialize/version their schemas on startup; Control and telemetry have separate one-shot initializers. Moving them to controlled deployment jobs requires an explicit application/deployment change. Preserve schema ownership and least privilege, whether they share a database service or not.

Gateway tickets and browser/session fencing are already shared in PostgreSQL. Multiple gateways additionally need a durable shared, access-controlled Data Protection key ring with at-rest protection, the same application identity and compatible schema/application versions. Task-local keys or incompatible rolling binaries can break every existing session. Back up compatible database state and keys together.

Instrumentation runs authenticated HTTP polling and an MQTT subscriber in each process today; multiple replicas can duplicate ingestion and events or race on reconciliation. Separate or coordinate ingestion, define idempotency and stale-state behavior, and ensure the dashboard can read shared state before scaling it.

### Scaling approach

The proposal scales each tier independently, using a metric that reflects that tier's own load. Device ingestion moves out of the web applications into a separate **ingestion worker** that reads device messages from a managed queue or stream. Each message must be processed idempotently, so duplicate delivery or a worker restart cannot create duplicate events or regress state.

| Tier | Proposed scaling | Notes |
|---|---|---|
| Edge (load balancer and WAF) | Managed or autoscaling service | Watch capacity units and request quotas. |
| Gateway BFF and static microsites | At least two replicas across zones after session/key/ingress validation; scale on browser request load | One public origin; PostgreSQL sessions and shared protected keys, not task-local state. |
| Accounts API | Scale independently after provisioning, outbox-worker concurrency and migration validation | Provider quotas, administration latency and revocation backlog matter as well as requests. |
| Building Control API | Keep one owner today; target multiple replicas or building partitions only after runtime redesign | The existing advisory lease deliberately prevents active-active Control. |
| Instrumentation API | Target multiple read-serving replicas after ingestion separation | The browser dashboard assets run in the gateway; today each API process also polls/subscribes. |
| Ingestion worker | Scale on queue depth, message age or stream lag; minimum one replica, never zero | Replaces per-process polling and MQTT ingestion. |
| PostgreSQL | One writer with high availability; read replicas for dashboard reads where lag is acceptable; connection pooling | Connection limits are likely to constrain scaling before CPU does. |
| Cache (optional) | Add Redis only when measured read load or push-based UI updates need it | Never authoritative; the system must work when the cache is empty or unavailable. |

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
  P1("Phase 1: one Control owner<br/>durable database and gateway keys") --> P2("Phase 2: separate ingestion worker<br/>durable runtime ownership and recovery")
  P2 --> P3("Phase 3: web replicas and autoscaling<br/>read replicas and pooling")
  P3 --> P4("Phase 4: optional cache<br/>only when measured")
  classDef default fill:#1E293B,stroke:#60A5FA,color:#F8FAFC;
```

1. **Correctness first:** start with one replica per application service, database high availability, durable gateway keys, backups and tested restores. This provides recovery, not application high availability.
2. **Ingestion and shared state:** move ingestion and polling out of Instrumentation into the queue- or stream-driven worker; define durable runtime ownership, idempotency and recovery before relaxing Control's single-owner guard.
3. **Independent service replicas:** validate gateway session/key sharing and Accounts worker concurrency, then scale those services and read-serving Instrumentation independently. Scale Control only after its ownership redesign is proven. Add read replicas and pooling based on load tests; never use lagging replicas for authorization, revocation or session-fencing decisions.
4. **Optional cache:** add a cache only if measurements show that database reads or push-based updates need it.

### Production readiness and open decisions

1. Retain the implemented Auth0/BFF/Accounts and building-authorization model. Decide whether to keep Auth0 on the selected cloud or fund a provider migration; define organization-level tenancy, audit/compliance and authorized production exposure. Do not publish the development ingress unchanged.
2. Choose ownership, durability and failure semantics for configuration, commands and observed device state; prove concurrent updates, task replacement, device reconnects, duplicate delivery, ordering and outage recovery.
3. Design PostgreSQL migrations and instrumentation ingestion coordination; establish retention, backup/restore and data migration tests.
4. Choose region, availability zones, capacity, availability target, recovery objectives, expected load and a monthly cost budget; size the service tiers and database capacity.
5. Specify the device and gateway protocols, onboarding, tenant/building isolation, telemetry flow, whether remote commands are required, and their authorization, replay protection and outage behavior.
6. Validate the existing authentication/authorization under the production ingress and TLS model, shared keys, provider outages, disable/revocation delays and concurrent sessions. Add network hardening, observability, compatible deployment/rollback, load and failover tests before production traffic or autoscaling.

## AWS

### Status and recommendation

ECS on AWS Fargate, an Application Load Balancer (ALB), Aurora PostgreSQL and AWS IoT Core remain a managed production option. Retain the implemented gateway plus three API services, and keep Auth0 initially to avoid coupling cloud hosting to an identity migration. Amazon Cognito user pools are an alternative described below, not an implemented provider. Size and price the design against fleet size, traffic, availability, recovery requirements and identity-provider costs.

The ALB terminates public TLS and routes one application hostname, for example `devices.example.com`, to the gateway. The gateway serves the dashboard/microsites and forwards authorized API requests privately. Accounts, Control, Instrumentation and the proposed worker are not public ALB application targets. The ALB is not a substitute for application authentication or authorization.

### Proposed architecture

![Proposed AWS architecture: WAF and ALB expose only the gateway BFF, which serves all microsites and calls three private APIs: Accounts, Building Control and Instrumentation. Auth0 remains the implemented identity provider; Cognito user pools require an adapter. IoT Core sends telemetry through SQS to a proposed ingestion worker. Application services use schema-scoped Aurora PostgreSQL, with RDS Proxy for compatible query paths; detailed session-affine lease routing is omitted. Horizontal scaling requires ownership, ingestion and session-key changes.](../assets/diagrams/production-aws.svg)

The diagram is a cloud target, not a deployment that exists today. It groups subnets across at least two Availability Zones (AZs). The private-API box represents **three independently deployed ECS services**, not one combined API process. Use private discovery/internal routing with TLS for gateway/API traffic, Instrumentation M2M polling, internal account provisioning and session revocation. Keep internal-only routes off the public listener. The gateway is the only browser application target group; separate public microsite hostnames are unnecessary.

The proposed ingestion worker is a fifth application service with no public ingress. An IoT rule sends device messages to SQS; the worker reconciles them into Aurora. IoT Core and SQS are managed services outside the VPC; reach SQS from private subnets through a VPC endpoint. Device arrows show proposed telemetry and optional commands, not implemented integration. Provider links show browser redirects and server-to-provider HTTPS, not an ALB authentication substitute. DNS, certificate management, detailed egress, deployment and logging are omitted for clarity.

The diagram uses [official AWS architecture icons](https://aws.amazon.com/architecture/icons/); the selected downloaded SVGs, including the Amazon SQS icon, are in [the icon directory](../assets/aws-icons/). The diagram embeds copies so it remains self-contained.

### Network and security

- **Public / DMZ edge:** place the internet-facing ALB in public subnets in at least two AZs, with a route to an internet gateway. This public edge is the proposed DMZ; an AWS subnet is not inherently a separate security boundary. Route HTTPS on port 443 to the correct target group; redirect or disable port 80. Use an ACM certificate, suitable TLS policy, and WAF rules appropriate to the exposure.
- **Private application tier:** place Fargate tasks in private subnets without public IPs. Only the gateway accepts ALB application traffic. Permit API ingress only from the specific gateway/service identities and security groups that need it; retain machine authorization on internal routes. Use TLS internally and restrict egress, including HTTPS to the identity provider. Configure NAT or the required VPC endpoints/routes for image pulls, logs, secrets, queues and other dependencies; validate every dependency, not just ECR.
- **Isolated database tier:** put Aurora in private database subnets across AZs, with no public access or internet route. Allow PostgreSQL port 5432 only from the application security groups that need it. Encrypt storage and backups, require TLS to the database, and use least-privilege database identities.
- **Application access:** retain Auth0 OIDC, server-side sessions, JWT API policies, local building membership, MFA gates, CSRF/session binding and the existing scoped M2M clients. See [identity options](#identity-options-auth0-or-amazon-cognito) before choosing Cognito. ALB/WAF do not perform these application checks. The current gateway requires an ingress credential and rejects forwarding headers; ALB is not a drop-in replacement for development NGINX. Design/test a production ingress contract with explicit trusted proxies, canonical host/scheme and HTTPS callbacks/cookies, strip untrusted forwarding and browser Authorization headers, and retain bounded sign-in/popup admission. Do not simply disable the existing guards.
- **Session durability:** share PostgreSQL tickets/browser state and a protected durable Data Protection key ring between gateway tasks. Test compatible application/schema rollout, account switching, MFA replacement, logout and revocation before adding replicas.
- **Secrets and telemetry:** use Secrets Manager, scoped task/execution IAM roles and rotation; never put credentials in images or logs. Send application logs and infrastructure metrics to CloudWatch with appropriate retention and alerts. Consider ALB access logs, audit trails, WAF rules and VPC flow logs with appropriate privacy controls.
- **IoT transport:** propose AWS IoT Core for device connectivity rather than operating a broker. Provision distinct device identities and certificates, mutual TLS, narrowly scoped IoT policies, secure onboarding, rotation and revocation. Give application workloads separate, least-privilege IAM identities and encrypted connectivity; choose and test the supported protocol and network route, including any needed VPC endpoints. Set message limits and monitor authentication failures and device connectivity. The existing MQTT implementation and topic contracts are not an AWS IoT Core integration; the current command handler lacks replay protection. Design idempotency and replay defenses before enabling commands. HTTP polling between applications remains a separate input.

### Identity options: Auth0 or Amazon Cognito

| Option | Status and implications |
|---|---|
| **Keep Auth0 on AWS** | Recommended first hosting step: reuse the current OIDC, management API, Actions, permissions and M2M contracts. Configure production callbacks/logout, tenant policies, secrets and operational limits; retain local Accounts and building membership. AWS hosting does not require Cognito. |
| **Amazon Cognito user pools** | Optional AWS-native replacement for user authentication and M2M token issuance. Use managed login/OIDC authorization code with PKCE and confidential server-side clients. Requires provider-specific implementation and migration, not merely a different `Security:Authority`. |
| **Cognito identity pools** | Not required for the current BFF model. Browsers do not need AWS IAM credentials to call the application. Device certificates/IoT policies and workload IAM roles are separate from human sign-in. |

The database's `(issuer, subject)` identity model is already generic, but provider administration and token semantics are not. Before offering Cognito:

1. **OIDC/session adapter:** support Cognito discovery, login/logout, scopes, refresh/revocation and the hosted MFA/step-up contract. The current `Auth0:*` settings and provider-specific gateway events must be adapted. Keep tokens server-side and retain PKCE, correlation/nonce, browser/session fencing, CSRF and safe return paths.
2. **Access-token validation:** validate signature, trusted user-pool issuer, lifetime, intended resource/client and `token_use=access`. Cognito access tokens use `client_id`; an `aud` claim is present when resource binding is requested. The current APIs require `Security:Audience`, so design and test resource binding or an explicit provider-specific validation policy for both user and M2M flows. Do not accept ID tokens or remove intended-resource/client validation just to make tokens pass.
3. **Permissions, account identity and MFA:** map trusted provider scopes/groups to the existing `permissions` contract, trusted local account UUID and verified MFA evidence. Current policies do not treat Cognito scopes/groups as Auth0 permissions automatically. A pre-token-generation Lambda may help, but access-token customization requires the appropriate trigger version/feature plan; M2M customization has its own support/pricing. Never derive privileged claims from client-writable profile attributes, assume that MFA configuration proves a completed challenge, or treat a Cognito group as building membership.
4. **Provisioning and administration:** implement Cognito equivalents for invited-user creation/email, account metadata, administrator bootstrap, disable/enable and token/session revocation through the durable outbox. Keep Accounts authoritative for local status/audit and Building Control authoritative for sharing. Provider token revocation does not make an offline JWT validator instantly reject all previously issued tokens; retain local status/session controls and define the accepted propagation window.
5. **Machine identities:** replace the three Auth0 M2M clients with separately scoped confidential clients and least-privilege grants. Adapt the current Auth0-specific machine-token detection as well as token acquisition/permission mapping, and prove that machine tokens cannot impersonate human local accounts.
6. **Migration and acceptance:** preserve local account UUIDs and memberships through an explicitly verified issuer/subject relinking process, never automatic email matching. Plan credential/MFA re-enrollment or migration, a controlled session cutover, rollback and old-issuer retirement. Test sign-in/out, invitations, disabled accounts, tenant/provider outages, claim rejection, MFA cancellation, cross-tab identity changes and M2M authorization against a real test user pool before enabling it.

These are migration requirements, not capabilities supplied by the current Auth0 adapter. Keep Auth0 as the baseline until Cognito has equivalent tested authorization and lifecycle behavior.

### AWS IoT integration

Propose IoT Core as the secure device boundary, independent of Auth0/Cognito human sign-in. Devices publish telemetry, and an IoT rule sends it to an SQS queue for the ingestion worker, which reconciles it into Aurora. The queue buffers bursts/outages and its backlog drives worker scaling. Use a dead-letter queue and idempotent processing because standard queues can duplicate and reorder messages. If strict per-device ordering is required, evaluate Kinesis Data Streams partitioned by device; the IoT Core SQS rule action does not support FIFO queues. Any future command dispatcher must originate in an authorized Building Control workflow and use a separately scoped workload identity; its detailed path is not drawn. Whether remote control is required and which commands are permitted remain decisions. Evaluate device shadows only after selecting the desired/reported-state reconciliation model.

### Data and scaling

Aurora PostgreSQL is the **proposed production database** for all four existing schemas: Control configuration/audit, Instrumentation telemetry, Accounts identities/audit/outbox and Gateway tickets/browser state. Keep schema-scoped runtime/migration roles. Validate compatibility, transactions, migrations and imports as described in the [shared prerequisites](#data-and-scaling-prerequisites); changing a connection string is not enough. Fargate task storage is ephemeral, so persist/protect gateway keys outside task-local storage. Aurora does not by itself make in-memory device state safe across replicas. Test IoT reconnects, duplicate delivery, ordering, provider/session recovery and database failover. Choose provisioned Aurora or Serverless v2 based on measured load.

After these prerequisites are proven, apply the [scaling approach](#scaling-approach) with these AWS services:

- Spread application tasks across at least two AZs and use health checks, graceful draining and deployment policies that preserve the state ownership invariant.
- **Gateway:** after shared-session/key and ingress validation, use at least two tasks across AZs and ALB requests-per-target tracking with CPU as a secondary metric, bounded maximums and cooldowns.
- **Private APIs:** do not use public ALB target metrics for APIs that are not public targets. Scale on per-service request/concurrency/latency and CPU metrics or a deliberately configured private load balancer. Validate Accounts worker coordination and Instrumentation ingestion separation first; retain one Control owner until its ownership redesign is complete.
- **Ingestion worker:** scale on SQS queue depth (`ApproximateNumberOfMessagesVisible`) per task, or on the age of the oldest message. Keep at least one task running.
- Load-test polling frequency, database connections and latency; more tasks do not automatically increase safe throughput.
- Place an Aurora writer and a reader in different AZs for compute failover; use the cluster writer endpoint for writes and only use readers where replica lag is acceptable. Use Aurora reader auto scaling for dashboard reads. Evaluate RDS Proxy for compatible query traffic and failover, but budget the per-building unpooled lease connections and validate session affinity; connect Control directly to the writer until its lease behavior through a proxy is proven. Test failover and restores; choose backup retention and recovery point/time objectives explicitly.
- **Optional cache:** add Amazon ElastiCache (Redis or Valkey) only under the conditions in the [scaling approach](#scaling-approach). Place it in the private application tier with encryption, authentication and Multi-AZ failover.

### Delivery and operations

Build the existing `gateway`, `accounts`, `simulator` and `instrumentation` [Docker targets](../../Dockerfile), scan/publish immutable images to ECR and deploy through version-controlled infrastructure as code. The `simulator` target currently contains the Building Control API; the gateway target includes the shell and both microsite asset sets. A separate physical-device ingestion-worker image is new work. Do not reuse the development `proxy` target as a production ingress unchanged.

Coordinate schema initialization/migrations as described in the shared prerequisites, with compatible application versions and gateway keys. Add authenticated smoke tests for OIDC, MFA, building isolation, M2M and revocation alongside readiness/liveness, telemetry-freshness alerts, tested rollback, restore drills and an incident runbook. Deploying application images does not deploy Auth0 Actions or provider configuration; version/review those separately. A running task does not prove that identity, telemetry or the database is healthy.

![Proposed delivery sequence: source and tests flow through build, test and scan, image publication to ECR, controlled database migration, ECS deployment, and authenticated smoke tests and health checks. Failed checks lead to rollback of a compatible release.](../assets/diagrams/production-delivery.svg)

This is a proposed delivery sequence; it is not the current CI/CD workflow. Rollback must account for irreversible schema changes and cannot by itself restore lost data.

### AWS references

- [AWS architecture icons and usage](https://aws.amazon.com/architecture/icons/) (icon package release 2026-07-31).
- [Fargate task networking](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-task-networking.html).
- [ECS service auto scaling](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/service-auto-scaling.html).
- [Scaling based on Amazon SQS](https://docs.aws.amazon.com/autoscaling/ec2/userguide/as-using-sqs-queue.html).
- [Amazon RDS Proxy](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy.html).
- [Aurora high availability](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Concepts.AuroraHighAvailability.html).
- [AWS IoT Core protocols and authentication](https://docs.aws.amazon.com/iot/latest/developerguide/protocols.html).
- [Cognito access-token claims and resource audience](https://docs.aws.amazon.com/cognito/latest/developerguide/amazon-cognito-user-pools-using-the-access-token.html).
- [Cognito JWT verification](https://docs.aws.amazon.com/cognito/latest/developerguide/amazon-cognito-user-pools-using-tokens-verifying-a-jwt.html).
- [Cognito pre-token-generation trigger versions and feature plans](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-lambda-pre-token-generation.html).
- [Current project architecture](../README.md#architecture-overview) and [project plan](../plans/plan.md).

## Azure

This is an alternative **proposal**, not an existing Azure deployment. It retains the gateway, three separate APIs, Auth0 by default, four PostgreSQL schemas, an IoT boundary, private service/data tiers and a proposed ingestion worker. Service behavior and availability differ; this is not a drop-in port of AWS infrastructure or the development deployment.

### Azure architecture

![Proposed Azure architecture: Application Gateway with WAF exposes the gateway BFF in an internal Container Apps environment. The BFF serves all microsites and calls three private APIs: Accounts, Building Control and Instrumentation. Auth0 is retained; an Entra replacement would need an adapter. IoT Hub and its Event Hubs-compatible endpoint feed a proposed ingestion worker. Application services use four schema-scoped PostgreSQL stores. Replica scaling requires ownership, ingestion and session-key changes.](../assets/diagrams/production-azure.svg)

Use Application Gateway WAF in its dedicated subnet, an internal Container Apps environment in a separate subnet and PostgreSQL Flexible Server private access in its own delegated subnet. Route the single public application hostname only to the BFF container app. The diagram's private-API group represents three separate apps with internal-only ingress; the fifth app, the proposed ingestion worker, has no ingress. Use private DNS, TLS and explicit internal service authorization, including current M2M polling/provisioning/revocation. IoT Hub is outside the VNet; device arrows represent proposed telemetry and possible commands, not implemented behavior.

The diagram uses [official Azure architecture icons](https://learn.microsoft.com/en-us/azure/architecture/icons/); selected downloaded SVGs are in [the Azure icon directory](../assets/azure-icons/), and copies are embedded in the diagram.

### Azure network and security

- **Public / DMZ edge:** use Application Gateway WAF with a public frontend, HTTPS listeners and appropriate rules, certificates and access logging. The dedicated gateway subnet is the proposed edge, not an authorization boundary by itself. Configure the internal environment so direct public access to the applications is not available.
- **Private application tier:** integrate the internal Container Apps environment with its own VNet subnet. Configure private DNS, gateway-to-app routing, internal service discovery, ingress restrictions and required egress for the registry, secrets, monitoring and IoT endpoints. Choose private endpoints or controlled outbound connectivity as supported by each dependency.
- **Private database tier:** use PostgreSQL Flexible Server private access, a dedicated delegated subnet and private DNS; deny public database access. Restrict connectivity to authorized workloads, enforce TLS and least-privilege database identities, and protect backups.
- **Identity:** retain the implemented Auth0/BFF, API JWT, MFA, membership and scoped M2M contracts. Entra ID for workforce users or Entra External ID for customer identities are optional future replacements, not current integrations or configuration-only switches. They need the same provider-lifecycle, claims, machine/human distinction and migration analysis as the [Cognito option](#identity-options-auth0-or-amazon-cognito). Use workload managed identities where supported and Key Vault for secrets/certificates; Azure workload identity does not automatically replace existing application JWT permissions.
- **Gateway security and sessions:** design/test the production proxy, canonical host/scheme, ingress admission and HTTPS cookie/callback contract rather than bypassing current guards. Share protected Data Protection keys and PostgreSQL browser/ticket state across BFF replicas; do not rely on Container Apps instance-local files.
- **Device security:** use individual device identities, certificate-based authentication where supported, provisioning and revocation, per-device authorization, encrypted transport, quotas and monitoring. Define safe behavior during outages; do not treat successful message submission as physical execution.

### Azure IoT and data

Azure IoT Hub is the proposed managed device boundary. Device-to-cloud telemetry can be consumed from its built-in Event Hubs-compatible endpoint by the ingestion worker; design partition ownership, checkpointing (for example in Blob Storage), replay, deduplication and recovery. Choose the IoT Hub partition count at creation from the expected parallelism, because it cannot be changed later and limits the number of active consumers. Alternatively, route messages to an Azure Service Bus queue and scale the worker on queue length. Select cloud-to-device messaging, direct methods or device twins only if appropriate to the final command and reconciliation requirements; validate the selected IoT Hub tier, protocol and delivery semantics. IoT Hub is not a general-purpose MQTT topic broker: the existing simulator's topics and handler need adaptation, and the integration is not implemented.

Apply the shared separation of desired configuration, command status and observed physical state, including acknowledgements, authorization, idempotency, expiry, replay defenses, stale/offline states and device-side safety. Decide how devices or gateways connect and are mapped to buildings before implementation.

Azure Database for PostgreSQL Flexible Server is the proposed database for all four application schemas. As with Aurora, validate schemas, migration/worker coordination, protected gateway keys and in-memory runtime redesign, with verified backups, transactions and recovery. Budget the per-building unpooled lease connections and both building-count limits. Do not place current session-level owner leases behind PgBouncer transaction pooling; use a validated session-affine path or connect Control directly to the writer. Evaluate zone-redundant high availability where supported, test failover/restores and specify recovery objectives/retention. Its standby/failover model is not identical to Aurora's writer/reader topology.

### Azure scaling and operations

Use a zone-redundant Container Apps environment where supported. Do not scale to zero for components that must continuously ingest telemetry. Scale only after state ownership and ingestion are safe across replicas, and load-test device, database and service limits. A single current simulator process is not highly available. After the prerequisites are proven, apply the [scaling approach](#scaling-approach) with these Azure services:

- **Edge:** Application Gateway v2 with WAF and autoscaling, with a minimum instance count for baseline traffic.
- **Gateway:** at least two replicas with HTTP concurrency rules after shared-session/key and ingress validation; bound maximum replicas and use CPU/memory as a backstop.
- **Private APIs:** independently scale Accounts and read-serving Instrumentation only after worker/ingestion coordination is proven. Keep one Control owner until runtime durability/fencing is redesigned; then choose request/concurrency or partition-aware metrics, not unconditional active-active replicas.
- **Ingestion worker:** a KEDA Event Hubs scale rule based on unprocessed events per partition, with a minimum of one replica and a maximum no greater than the IoT Hub partition count. If Service Bus is used instead, scale on queue length.
- **Database:** PostgreSQL Flexible Server with zone-redundant high availability, vertical compute/storage scaling and read replicas where lag is acceptable. Use built-in PgBouncer only for compatible connection paths, preserving a direct or validated session-affine path for owner leases.
- **IoT Hub:** scale by tier and number of units, sized from daily message volume and throttling limits.
- **Optional cache:** Azure Cache for Redis, only under the conditions in the [scaling approach](#scaling-approach). Do not replace authoritative membership/status/session stores with a cache; document any permitted status-cache window.

Build/scan the four application Docker targets and publish immutable images to Azure Container Registry; add the worker image when implemented. Deploy through version-controlled infrastructure as code with compatible schema/key rollout and separately managed provider configuration. Use Azure Monitor/Log Analytics for identity failures, service health, telemetry freshness and operational alerts, with tested rollback, backups and restores. Define region, availability, capacity and cost targets first. The [AWS delivery diagram](../assets/diagrams/production-delivery.svg) illustrates the equivalent sequence, but substitute ACR/Container Apps for its AWS-specific ECR/ECS labels.

### Azure references

- [Azure architecture icons and usage](https://learn.microsoft.com/en-us/azure/architecture/icons/).
- [Application Gateway WAF with internal Container Apps](https://learn.microsoft.com/en-us/azure/container-apps/waf-app-gateway).
- [Azure Container Apps overview](https://learn.microsoft.com/en-us/azure/container-apps/overview).
- [Container Apps scale rules](https://learn.microsoft.com/en-us/azure/container-apps/scale-app).
- [IoT Hub built-in events endpoint](https://learn.microsoft.com/en-us/azure/iot-hub/iot-hub-devguide-messages-read-builtin).
- [IoT Hub messaging and tiers](https://learn.microsoft.com/en-us/azure/iot-hub/iot-hub-devguide-messaging).

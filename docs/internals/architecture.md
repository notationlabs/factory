# Architecture

Notation Factory separates webhook routing and credentials in a central hub from agent execution in isolated per-container Workers. `@notation/factory` supplies the platform-independent routing, deployer evaluation, and container runner engines, while provider and platform plugins bind them to Cloudflare, GitHub, and agent CLIs.

```mermaid [Hub and outpost architecture]
flowchart LR
  GH["GitHub Webhooks"] -->|POST /webhook/github/gh| Router["Router Worker"]
  CLI["factory CLI"] -->|POST /admin/*| Router
  Deploy["notation deploy"] -->|POST /sync| Router

  Router <-->|RPC service binding| Channel["Channel Worker"]
  Router -->|Durable Object| Inbox["DeliveryInbox DO"]
  Router <-->|RPC service binding| Deployer["Deployer Worker"]

  Deployer -->|Evaluate config| Loader["Worker Loader Isolate"]
  Deployer --> Node["Private deployment Container"]
  Node --> State["Stage outpost state Worker"]
  Node -->|Push to Artifacts| Builds["Workers Builds"]
  Builds -->|Wrangler| Outpost
  Deployer -->|Signed POST /runs| Outpost["Outpost Worker"]

  Outpost -->|HTTP :8080| Runner["Container Runner"]
  Runner -->|POST /messages, /relay, /tokens| Router
  Runner -->|http://state.factory| Outpost
  Outpost -->|RPC getState / putState| Deployer
  Container["Container"] -->|http://name.factory| Outpost
  Outpost -->|ServiceGateway binding| Router
  Router -->|service binding| Service["Service Worker"]
```

## Control plane vs data plane

The private Node Container receives the outpost state token and the Builds user token. Outpost containers receive short-lived clone and policy tokens per run. They have no access to the deployment Container or the state token.

| Worker | Role and credentials |
| :--- | :--- |
| `Router` | Holds root and sync keys; reaches channel Workers, `Deployer`, `DeliveryInbox`, and service Workers |
| `Channel` | Holds App private key, client secret, and webhook secret; reaches GitHub API and OAuth |
| `Deployer` | Evaluates configs in Worker Loader, calls the private deployment Container, watches builds and serves run credentials |
| `OutpostState` | Authenticates Notation connections with a stage-specific vault secret and routes each deployment to its Durable Object |
| `Outpost` | Verifies signed runs via `Deployer` RPC; proxies state RPC, container HTTP traffic, and requests to services through the router |
| Service | Holds its own bindings; reached only through the router's `ServiceGateway` |

## Three runtime flows

Every interaction follows one of three paths through those Workers:

| Flow | Execution path |
| :--- | :--- |
| Deploy outpost | `push`, `installation`, or `POST /sync` evaluates `.factory/` in `WorkerLoader`, builds image, writes `FACTORY_STATUS` |
| Dispatch run | `issue` or `issue_comment` webhook verifies trust, stores in `DeliveryInbox`, resolves `worktree`, mints tokens, posts run |
| Execute and persist | Outpost `Container` alarm restores worktree and session, runs agent CLI, streams replies, snapshots back to R2 |

## Storage layout

On Cloudflare, the router and deployer share one KV namespace and one R2 bucket owned by the router.

### KV keys

| Key prefix | Stored value |
| :--- | :--- |
| `config` | Router configuration |
| `outposts/*` | Evaluated outpost configurations |
| `outpost-files/*` | Raw `.factory/` source snapshots |
| `deploys/*` | Last deploy status per repository |
| `builds/*` | Latest build state per container |
| `deliveries/failed/*` | Failed deliveries kept for 7 days |
| `sessions/*` | What each session ID names, by its ID |
| `outpost-workers/*` | Legacy inventory used during adoption |
| `outpost-source/*` | Legacy hashes imported during adoption |
| `outpost-settings/*` | Deployer settings per hub |

### Deployment records

`OutpostDeployment` keeps a durable repo index. `BuildWatch` stores the current hash, push and build intents, and pending watches. The stage's state Worker holds the [Notation deployment graph for each repo](./cloudflare-builds.md#deployment-state).

### R2 object keys

| Object key | Stored artifact |
| :--- | :--- |
| `outposts/<containerId>/worktrees/*` | Incremental branch git bundles |
| `outposts/<containerId>/scratch/*` | Scratch worktree git bundles |
| `outposts/<containerId>/sessions/*` | Archived agent session transcripts and metadata |

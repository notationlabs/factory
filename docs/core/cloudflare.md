# Cloudflare Provider

`@notation/factory-cloudflare` runs a Notation Factory hub and its repository outposts on Cloudflare Workers, Durable Objects, KV, R2, Secrets Store, and Containers.

```sh [Terminal]
@pm.dev("@notation/factory @notation/factory-cloudflare @notation/factory-github @notation/factory-claude")
```

Declare `cloudflare.Vault`, `cloudflare.Router`, and `cloudflare.Deployer` in `factory.infra.ts`. Place your code host before the deployer so runner modules bundle at construction time.

```ts [factory.infra.ts]
import * as claude from "@notation/factory-claude";
import * as cloudflare from "@notation/factory-cloudflare";
import * as github from "@notation/factory-github";
import { sources } from "@notation/std/resources";

const vault = new cloudflare.Vault("vault");
const router = new cloudflare.Router("router", { vault });

const gh = new github.Connection("gh", { org: "acme", router });
new github.CodeHost("github", { connection: gh, allow: [{ owner: "acme" }] });
new github.OperatorAuth("operators", { connection: gh, users: ["alice"] });

const claudeToken = new sources.Env("claude-oauth-token", {
  config: { key: "CLAUDE_CODE_OAUTH_TOKEN", track: "scrypt" },
});
const claudeAccount = new claude.Account("claude", {
  auth: vault.secret({ id: "claude-oauth-token", value: claudeToken.credentials.value }),
});

new cloudflare.Deployer("deployer", {
  router,
  vault,
  accounts: [claudeAccount],
  accountId: "your-cloudflare-account-id",
  regions: ["WEUR"],
  sleepAfter: "10m",
  maxInstances: 5,
});
```

## Outpost state and upgrades

The hub keeps its configured Notation state. Each hub stage also creates a dedicated Cloudflare Worker backed by Durable Objects for outpost state. The state token in the vault covers that stage's outpost deployments. Factory gives each repo its own Notation deployment and pins the store URL. Agent containers have no access to that token.

The deployer runs Notation 0.36.0 in Node 24 in a private hub Container. **Docker must be running on the machine that runs `factory infra up` whenever Notation builds the deployer image.** This includes the first deployment, the first upgrade from the Worker-only deployer, a changed image, or a missing registry image. The builder must support `linux/amd64`. Dry runs and teardown need no Docker daemon. Cloudflare Workers Builds handles repository image builds.

When upgrading an existing hub, keep the app, stage and hub state intact. Use `state: sqlite()` if your previous hub used the default local database. Keep the existing store setting if your hub already uses remote state. Back up the hub state and allow pending builds to finish before the upgrade.

1. The hub registers each repo in the legacy Worker inventory, including repos due for removal. It verifies ownership against Cloudflare and records the live resources and previous source hash. This pass never pushes a commit, uploads a Worker or starts a build.
2. The router queues the normal sync. A changed source, including a changed Factory Worker bundle, or a previous terminal failure can start a build in this pass. An unchanged source keeps the current Worker, container and worktrees.
3. Removing a repo destroys its tracked deployment. Hub teardown uses the same path, one repo per signed request. It stops on conflicting ownership, an active build or an incomplete handoff. It never deletes by name prefix.

If a check fails, keep the hub, vault and state store intact. Compare the recorded IDs with the live repo, trigger, Worker bindings and application. Restore the original bindings or permissions and rerun the interrupted operation. For a lost build response, check the Worker build history and Artifacts `main` before syncing again. If the running deployer or its token is unavailable, repair the hub with its original state before attempting teardown. A hub from before this upgrade needs a successful upgrade before `factory infra down`.

### Recovering an interrupted build

Retry the sync first. Factory can usually recover a lost response from the Artifacts commit and Workers Builds history. If Wrangler published the Worker but failed to create its Container application, push the corrected source. Factory checks the Worker bindings and reuses its Durable Object namespace. If a previously recorded application has disappeared, Factory stops instead.

**Only confirm an operation you can verify independently.** For example, if Cloudflare created a build but Factory found several possible matches, check the Worker tag, linked trigger, Artifacts repo ID and `main` commit against Cloudflare's activity and build history. Use the build UUID from the matching run. A matching Worker name alone does not establish ownership.

Run this from a trusted hub administration script. Supply the router URL, the hub's sync key and the outpost prefix from the same stage. The sync key authorises teardown, so keep it out of repo code and logs.

```ts
import { repairOutpost } from "@notation/factory-cloudflare";

await repairOutpost(routerUrl, syncKey, prefix, {
  kind: "started",
  repo: "acme/api",
  container: "dev",
  worker: workerName,
  repoId: artifactsRepoId,
  tag: workerTag,
  trigger: triggerUuid,
  commit: artifactsCommit,
  build: buildUuid,
});
```

Every repair requires `repo`, `container`, `worker` and `repoId`. Choose the operation that matches the interruption, then rerun the sync or removal.

| `kind` | Additional fields | What to verify |
| --- | --- | --- |
| `repo` | None | Factory created this Artifacts repo. It has no `main` commit or Worker yet. |
| `worker` | `tag` | Factory reserved this exact Worker ID and lost the response. The Worker has no versions, trigger or application, and the repo has no `main` commit. |
| `trigger` | `tag`, `trigger`, `commit` | Factory created this trigger but lost the response before starting the build. |
| `started` | `tag`, `trigger`, `commit`, `build` | Workers Builds accepted the initial request with this UUID. Factory watches it without starting another build. |
| `not-started` | `tag`, `trigger`, `commit` | Cloudflare never accepted the initial start. Allow for delayed visibility before confirming. |
| `retry-started` | `tag`, `trigger`, `commit`, `build` | Cloudflare accepted the delayed retry. Confirm the retry's UUID after checking its trigger, branch, commit and start time. The original build UUID is invalid here. |
| `retry-not-started` | `tag`, `trigger`, `commit` | Cloudflare never accepted the delayed retry. Wait at least five minutes. Factory reports the original failure. |
| `application` | `tag`, `trigger`, `appId`, `namespaceId` | The first build created this application before Factory could record its ID. The namespace matches the serving Worker's `OUTPOSTS` binding. |

If you cannot verify the operation, leave it blocked. A repair cannot replace an ID that Factory has already recorded.

## Authentication and tokens

Deploying and tearing down a Cloudflare hub uses two API tokens alongside your Cloudflare account login.

### Wrangler login vs `CLOUDFLARE_API_TOKEN`

Run `npx wrangler login` locally or export `CLOUDFLARE_API_TOKEN` for standard Workers, KV, R2, and Secrets Store resources. Set the API token in the environment to manage the Artifacts namespace and the hub Container. The running deployer uses the vault’s user token to reconcile and remove outposts.

| Token scope | Required for |
| :--- | :--- |
| `Artifacts Edit` | Creating and deleting the Artifacts namespace |
| `Workers Scripts Edit` | Managing the hub Workers and state endpoint |
| `Containers Edit` | Reading and pushing the deployment image and managing its application |

### Interactive Builds token prompt

Cloudflare Workers Builds rejects account API tokens and requires a user API token. On the first `factory infra up`, Factory opens a local browser page with a pre-filled Cloudflare dashboard link requesting the seven required user permissions: Workers Scripts Edit, Containers Edit, Cloudchamber Edit, Workers CI Edit, Artifacts Read, Artifacts Edit, and Account Settings Read.

Once you create the token in Cloudflare and paste it into the local prompt, Factory verifies it, stores it in the vault, and binds it to the deployer Worker as `CLOUDFLARE_BUILDS_TOKEN`. When you later run `factory infra down`, Factory prints the token ID so you can revoke it from your Cloudflare profile.

## Vault and Secrets Store sharing

`new cloudflare.Vault(id)` provisions or attaches to your account's shared Cloudflare Secrets Store. Every Factory hub in the same Cloudflare account shares that single Secrets Store, while isolating secret entries by Notation application and stage.

Notation names each secret `<app>--<stage>--secret-<id>-<instance>`, adding an eight-character hex suffix. Secret values are write-only from outside Workers and cannot be read back through the API. Running `factory infra down` deletes only the current hub's prefixed secrets, leaving the store and other hubs untouched.

## Router and Deployer options

`cloudflare.Router` requires a `cloudflare.Vault` and an active `workers.dev` subdomain on the account. `cloudflare.Deployer` accepts these options alongside the router, vault, accounts, and optional secrets:

| Option | Behavior |
| :--- | :--- |
| `accountId` | Target account for outposts, defaulting to `CLOUDFLARE_ACCOUNT_ID` |
| `regions` | Region allowlist restricting where outpost containers start |
| `sleepAfter` | Idle timeout before stopping an inactive container |
| `maxInstances` | Maximum number of awake instances of each outpost container; defaults to `5` |

The `sleepAfter` timeout defaults to `10m` and accepts seconds, minutes, or hours. When `regions` is omitted, Cloudflare starts containers near the incoming request.

Valid `regions` codes in `cloudflare.Deployer`:

| Code | Region |
| :--- | :--- |
| `ENAM` | Eastern North America |
| `WNAM` | Western North America |
| `EEUR` | Eastern Europe |
| `WEUR` | Western Europe |
| `APAC` | Asia-Pacific |
| `SAM` | South America |
| `ME` | Middle East |
| `OC` | Oceania |
| `AFR` | Africa |

## Hub services

A hub can run services for its containers. Each service is a Worker that `cloudflare.Service` binds to the router. Every container on the hub reaches the service at `http://<name>.factory`, with no credential, and the service gets each request with `x-factory-repo` and `x-factory-container`:

```ts [factory.infra.ts]
new cloudflare.Service("drafts", { router, worker: drafts });
```

See [Services](../authoring/services.md) for how to write one.

## Deployed hub resources

A Cloudflare hub spans shared routing infrastructure in your hub stage plus per-container outpost Workers provisioned dynamically as repositories subscribe.

```mermaid [Hub resource topology]
flowchart LR
  V["cloudflare.Vault (Secrets Store)"] --> R["Router Worker"]
  V --> C["Channel Workers"]
  V --> D["Deployer Worker"]
  R --> KV["FACTORY_KV & FACTORY_BUCKET"]
  R --> DO1["DeliveryInbox & RepoSync DOs"]
  D --> N["Private Node Container"]
  N --> State["Outpost state Worker and Durable Objects"]
  N --> Art["Artifacts Namespace"]
  Art --> Builds["Workers Builds and Wrangler"]
  D --> DO2["BuildWatch DO & WorkerLoader"]
  Builds --> Out["Outpost Workers & Containers"]
```

Each component provisions dedicated Cloudflare resources scoped to your hub's app and stage:

| Component | Resources provisioned |
| :--- | :--- |
| `cloudflare.Vault` | Shared account Secrets Store and stage-scoped secret entries |
| `cloudflare.Router` | Router Worker, channel Workers, KV namespace, R2 bucket, `DeliveryInbox` and `RepoSync` Durable Objects |
| `cloudflare.Deployer` | Private deployer Worker and Node Container, state Worker, Durable Objects for deployment state and build watches, Worker Loader, and Artifacts namespace |
| `cloudflare.Service` | A binding of the service's Worker on the router Worker |

For each container declared in an outpost's `.factory/infra.ts`, the deployer creates an Artifacts repository, pushes container sources, triggers Workers Builds, and hosts a Durable Object Container using the container's `instanceType` or `standard-1` by default. Each worktree has its own Durable Object and container instance.

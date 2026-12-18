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

const stateToken = new sources.Env("state-token", {
  config: { key: "NOTATION_STATE_TOKEN", track: "scrypt" },
});

new cloudflare.Deployer("deployer", {
  router,
  vault,
  state: {
    name: "acme-factory-state",
    token: vault.secret({ id: "state-token", value: stateToken.credentials.value }),
  },
  accounts: [claudeAccount],
  accountId: "your-cloudflare-account-id",
  regions: ["WEUR"],
  sleepAfter: "10m",
  maxInstances: 5,
});
```

## Authentication and tokens

Deploying and tearing down a Cloudflare hub uses two API tokens alongside your Cloudflare account login.

### Wrangler login vs `CLOUDFLARE_API_TOKEN`

Run `npx wrangler login` locally or export `CLOUDFLARE_API_TOKEN` for standard Workers, KV, R2, and Secrets Store resources. Creating the Artifacts namespace and deleting outpost Workers during deploy or teardown still requires that API token in the environment.

| Token scope | Required for |
| :--- | :--- |
| `Artifacts Edit` | Creating and deleting the Artifacts namespace |
| `Workers Scripts Edit` | Deleting outpost Workers during `factory infra down` |
| `Containers Edit` | Deleting outpost container applications during `factory infra down` |

### Interactive Builds token prompt

Cloudflare Workers Builds rejects account API tokens and requires a user API token. On the first `factory infra up`, Factory opens a local browser page with a pre-filled Cloudflare dashboard link requesting the seven required user permissions: Workers Scripts Edit, Containers Edit, Cloudchamber Edit, Workers CI Edit, Artifacts Read, Artifacts Edit, and Account Settings Read.

To deploy without a browser, such as in CI, create the token first and export it as `CLOUDFLARE_BUILDS_TOKEN`. Factory then uses it instead of asking.

Once you create the token in Cloudflare and paste it into the local prompt, Factory verifies it, stores it in the vault, and binds it to the deployer Worker as `CLOUDFLARE_BUILDS_TOKEN`. When you later run `factory infra down`, Factory prints the token ID so you can revoke it from your Cloudflare profile.

## Vault and Secrets Store sharing

`new cloudflare.Vault(id)` provisions or attaches to your account's shared Cloudflare Secrets Store. Every Factory hub in the same Cloudflare account shares that single Secrets Store, while isolating secret entries by Notation application and stage.

Notation names each secret `<app>--<stage>--secret-<id>-<instance>`, adding an eight-character hex suffix. Secret values are write-only from outside Workers and cannot be read back through the API. Running `factory infra down` deletes only the current hub's prefixed secrets, leaving the store and other hubs untouched.

## State store

Notation keeps a record of what it has deployed, called its state. Factory has two:

- **The hub's state:** `state` in `notation.config.ts` is where Notation keeps the state of the hub, such as its Workers and secrets.
- **The outposts' state:** the `state` option of `cloudflare.Deployer` is where the deployer keeps the state of the outposts that it deploys.

On a new hub, use the same remote store for both:

1. Set `state` in `notation.config.ts` to `cloudflare.stateStore({ name, token })`. The first `factory infra up` creates the store.
2. Pass the same name and token to the deployer as `state: { name, token }`, with the token as a vault secret.

The store keeps the hub and each repo's outpost in separate Durable Objects, so their state is never mixed. If the store is on another Cloudflare account, pass its `url` to the deployer in place of `name`.

Both also take `sqlite()` from `@notation/core/config`. Don't use it in production. In `notation.config.ts` it keeps the hub's state in a local file, `.notation/workflows.db`, so only that machine can deploy the hub. In the deployer it keeps the outposts' state in the deployer's own Durable Objects.

### Upgrade an existing hub

Hubs from before the `state` option keep the hub's state in `.notation/workflows.db`. Notation doesn't move state between stores. If you change the hub's `state` to a remote store, Notation loses track of the hub that's running, and creates a new one next to it.

1. Set `state: sqlite()` in `notation.config.ts`, and keep the hub's `.notation/workflows.db`.
2. Create a remote store for the outposts from a config of its own:

   ```ts [outposts-state.config.ts]
   import * as cloudflare from "@notation/cloudflare/services";
   import { defineConfig } from "@notation/core/config";
   import { sources } from "@notation/std/stateless";

   const stateToken = new sources.Env("state-token", { config: { key: "NOTATION_STATE_TOKEN" } });

   export default defineConfig({
     app: "acme-factory-state",
     entry: "factory.infra.ts",
     defaultStage: "prod",
     state: cloudflare.stateStore({ name: "acme-factory-state", token: stateToken.credentials.value }),
   });
   ```

   ```bash [Terminal]
   npx notation state deploy --config outposts-state.config.ts
   ```

3. Pass the store's name and token to the deployer as `state: { name, token }`, and run `factory infra up`.

The deployer takes over the outposts that the hub already has, and builds each container once more.

### Change the outposts' store

You can point the deployer at another store. The next deploy of each repo finds its outpost's resources by name, records them in the new store, and builds each container once more. A container that you remove before that deploy stays in Cloudflare, so deploy each outpost once before you remove containers from it.

## Router and Deployer options

`cloudflare.Router` requires a `cloudflare.Vault` and an active `workers.dev` subdomain on the account. `cloudflare.Deployer` accepts these options alongside the router, vault, accounts, and optional secrets. `state` is required:

| Option | Behavior |
| :--- | :--- |
| `state` | Where Notation keeps the state of outposts. See [State store](#state-store) |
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
  D --> Art["Artifacts Namespace"]
  D --> DO2["OutpostDeployment DOs & WorkerLoader"]
  D --> Out["Outpost Workers & Containers"]
```

Each component provisions dedicated Cloudflare resources scoped to your hub's app and stage:

| Component | Resources provisioned |
| :--- | :--- |
| `cloudflare.Vault` | Shared account Secrets Store and stage-scoped secret entries |
| `cloudflare.Router` | Router Worker, channel Workers, KV namespace, R2 bucket, `DeliveryInbox` and `RepoSync` Durable Objects |
| `cloudflare.Deployer` | Deployer Worker, `OutpostDeployment` Durable Objects, `WorkerLoader` binding, Artifacts namespace, and outpost Workers |
| `cloudflare.Service` | A binding of the service's Worker on the router Worker |

For each container declared in an outpost's `.factory/infra.ts`, the deployer creates an Artifacts repository, pushes container sources, triggers Workers Builds, and hosts a Durable Object Container using the container's `instanceType` or `standard-1` by default. Each worktree has its own Durable Object and container instance.

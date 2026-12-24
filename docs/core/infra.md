# Declaring Infra

Declare your organization's shared Notation Factory hub in `factory.infra.ts` alongside `notation.config.ts` and `factory.config.ts`. One hub serves every allowed repository outpost in your organization.

## Hub components

A hub declares its vault, router, GitHub connection, code host, access roles, agent accounts, and deployer:

```ts [factory.infra.ts]
import * as claude from "@notation/factory-claude";
import * as cloudflare from "@notation/factory-cloudflare";
import * as github from "@notation/factory-github";
import { sources } from "@notation/std/resources";

const vault = new cloudflare.Vault("vault");
const router = new cloudflare.Router("router", { vault });

const gh = new github.Connection("gh", { org: "acme", router });

new github.CodeHost("github", {
  connection: gh,
  allow: [{ owner: "acme" }],
});

new github.Access("access", {
  connection: gh,
  roles: {
    admin: {
      who: github.user("alice"),
      can: ["deploys:read", "deliveries:read", "deliveries:replay"],
    },
  },
});

const claudeToken = new sources.Env("claude-oauth-token", {
  config: { key: "CLAUDE_CODE_OAUTH_TOKEN", track: "scrypt" },
});
const claudeAccount = new claude.Account("claude", {
  auth: vault.secret({
    id: "claude-oauth-token",
    value: claudeToken.credentials.value,
  }),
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
  regions: ["WEUR"],
});
```

Each component has a distinct responsibility in the hub:

| Component | Role |
| :--- | :--- |
| `Vault` | Stores secrets in Cloudflare Secrets Store and binds them selectively |
| `Router` | Receives webhook deliveries, matches outpost triggers, and relays replies |
| `Deployer` | Evaluates outpost configs, builds container images, and starts agent runs |
| `Connection` | Registers a GitHub App webhook feed and bot identity with the router |
| `CodeHost` | Defines allowed repositories and mints scoped installation tokens for runs |
| `Account` | Supplies runtime credentials injected into containers listing that runtime |
| `Access` | Declares roles: which GitHub users, teams or collaborators may use which admin commands, on which repos. See [`Access`](../reference/github.md#hub-classes-access) |

Each repository then declares its own triggers, containers, policies, and agents in `.factory/infra.ts`. See [Declaring Outposts](./outposts.md).

Register an `Account` on the deployer for each runtime. The hub supplies its installer, runner and any account secrets. To add support for another provider, channel, or runtime, see [Plugin Overview](../authoring/plugins.md).

## Hub configuration files

Alongside `factory.infra.ts`, the hub repository uses `notation.config.ts` for deployment metadata and `factory.config.ts` for CLI settings:

::code-group

```ts [notation.config.ts]
import * as cloudflare from "@notation/cloudflare/services";
import { defineConfig } from "@notation/core/config";
import { sources } from "@notation/std/stateless";

const stateToken = new sources.Env("state-token", { config: { key: "NOTATION_STATE_TOKEN" } });

export default defineConfig({
  app: "acme-factory",
  state: cloudflare.stateStore({ name: "acme-factory-state", token: stateToken.credentials.value }),
  entry: "factory.infra.ts",
  defaultStage: "prod",
});
```

```ts [factory.config.ts]
export default {
  router: "https://your-router-url.workers.dev",
  loadEnv: "op run --env-file .env --",
};
```

::

`factory.config.ts` is optional and accepts two fields:

| Field | Purpose |
| :--- | :--- |
| `router` | Hub router URL called by `factory infra status` and `factory infra replay` in this directory. Without it, they call the hub that you've signed in to |
| `loadEnv` | Command prefix executed before `notation` during `up` and `down` |

`factory infra up` prints the router URL on first deploy and whenever the URL changes.

## Deployer options and outpost secrets

`cloudflare.Deployer` accepts placement, idle timeout, and repository-scoped secret options alongside `router`, `vault`, and `accounts`:

| Option | Behavior |
| :--- | :--- |
| `accountId` | Cloudflare account for outpost Workers; defaults to `CLOUDFLARE_ACCOUNT_ID` |
| `regions` | Allowed Cloudflare container regions such as `["WEUR"]` |
| `sleepAfter` | Idle duration before sleeping containers; defaults to `"10m"` |
| `maxInstances` | Maximum number of awake instances of each container; defaults to `5` |
| `secrets` | Array of `OutpostSecret` entries scoped to matching repositories |

Use `OutpostSecret` from `@notation/factory` to pass repository-specific environment variables through the vault without sharing them across other outposts. See [Secrets](./secrets.md) and [Cloudflare Provider](./cloudflare.md).

## Multiple connections and accounts

Declare multiple `github.Connection` resources to connect separate organizations or personal accounts, and pass multiple `Account` resources to support Claude Code, Codex, Cursor Agent, and Droid in the same hub:

```ts [factory.infra.ts]
const orgGh = new github.Connection("acme-gh", { org: "acme", router });
const personalGh = new github.Connection("personal-gh", { router });

new github.CodeHost("github", {
  connection: orgGh,
  allow: [{ owner: "acme" }],
});
```

Omitting `org` creates a GitHub App under your personal GitHub account instead of an organization. A hub may have multiple connections, but only one connection backs `CodeHost`.

## Deploying, inspecting, and tearing down

Reconcile the hub with `factory infra up`, inspect repository deploys and failed deliveries with `factory infra status`, or tear down the hub with `factory infra down`:

```bash [Terminal]
factory infra up --dry-run
factory infra up
factory infra up --credential <id>.<credential>@<hash>=<var>
factory infra status
factory infra replay
factory infra down
```

Every `factory infra up` triggers the router to redeploy all allowed, installed repositories from their default branches and remove unallowed outpost configs. See [CLI Guide](./cli.md) for all command flags.

`factory infra down` deletes outpost Workers matching the deployer prefix first, then tears down the deployer, router, Artifacts namespace, and vault secrets. Because GitHub Apps and Cloudflare user builds tokens cannot be deleted via API, Factory opens their settings pages for you to delete them there. It shows what it will delete and asks first. To use the App with a new hub, keep it, and set `app` to its slug on the new hub's `github.Connection`. The new hub then has the App's installations.

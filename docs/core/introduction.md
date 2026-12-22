# Introduction

Notation Factory runs coding agents in remote containers triggered by events in your GitHub repositories. Declare your organization's shared hub once, then connect individual repositories as outposts with their own containers, agent profiles, and permissions.

- :yes Starts an agent from a GitHub issue, or from a comment that mentions it
- :yes Works on each issue in its own branch and git worktree
- :yes Posts progress and the agent's reply on the issue
- :yes Gives each agent a GitHub token with only the permissions you grant

::facts

- Version: :version
- Licence: MIT
- Hub runs on: [Cloudflare](./cloudflare.md)
- Source: [GitHub](https://github.com/notationlabs/factory)

::

## The hub

An organization deploys one shared hub in `factory.infra.ts` alongside its Notation project config:

::code-group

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
});
```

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

::

Each hub groups four concerns:

- **Vault** – Stores encrypted secrets and binds each credential only to the service that needs it.
- **Router** – Receives GitHub webhook events, checks trigger rules, and relays replies back to threads.
- **Connections and accounts** – Registers your GitHub App, repository allowlist, operator access list, and agent credentials.
- **Deployer** – Evaluates outpost configs, builds container images, and starts agent runs.

## Outposts

Each repository defines its own outpost in `.factory/infra.ts` without naming the hub's cloud provider:

```ts [.factory/infra.ts]
import { Container, Trigger } from "@notation/factory";
import * as claude from "@notation/factory-claude";
import * as github from "@notation/factory-github";

const gh = github.Connection.get("gh").channel({ id: "issues" });

const code = new github.Policy("code", {
  permissions: { contents: "write", pull_requests: "write" },
});

const dev = new Container("dev", {
  runtimes: [claude.runtime],
  policies: [code],
});

const coder = new claude.Agent("coder", {
  model: "claude-opus-5-5",
  effort: "high",
});

new Trigger("mention", {
  event: gh.issueComment({
    mention: "@claude",
    from: github.collaborators(),
  }),
  worktree: (event) => `issue-${event.issue.number}`,
  agent: coder,
  container: dev,
});
```

When a collaborator comments `@claude` on an issue, Factory checks out the named branch in a container worktree, runs `coder` with a scoped repository token, and posts the reply back to the issue. See [Declaring Outposts](./outposts.md).

## Deploy and subscribe

Deploy the hub with `factory infra up`, then run `factory repo install` inside each repository you want to serve. Once subscribed, pushing updates under `.factory/` on the default branch rebuilds and updates that repository's outpost automatically. See [Quickstart](./quickstart.md).

## Supported tools

Each tool has its own package. [Installation](./installation.md#package-summary) lists which ones the hub and the outposts need.

::table{open stack}

| Tool | Package | Used for |
| :--- | :--- | :--- |
| :logo{name=github} [GitHub](../reference/github.md) | `@notation/factory-github` | Triggers, replies and repository tokens |
| :logo{name=claude} [Claude Code](../reference/claude.md) | `@notation/factory-claude` | Coding agent |
| [Codex](../reference/codex.md) | `@notation/factory-codex` | Coding agent |
| :logo{name=cursor} [Cursor](../reference/cursor.md) | `@notation/factory-cursor` | Coding agent |
| :logo{src="../logos/droid.svg"} [Droid](../reference/droid.md) | `@notation/factory-droid` | Coding agent |
| :logo{name=cloudflare} [Cloudflare](./cloudflare.md) | `@notation/factory-cloudflare` | The hub and its containers |

::

`@notation/factory` has the core resources, and `@notation/factory-cli` has the `factory` command.

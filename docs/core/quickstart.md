# Quickstart

Deploy a Notation Factory hub on Cloudflare, subscribe a GitHub repository, and trigger Claude Code from an issue comment. Complete [Installation](./installation.md) first so `factory`, Bun, and `gh` are available on your machine.

## 1. Configure and deploy the hub

In a new hub repository, install the hub dependencies:

```bash [Terminal]
@pm.dev("@notation/cli @notation/core @notation/cloudflare @notation/std @notation/factory @notation/factory-cloudflare @notation/factory-github @notation/factory-claude")
```

Pass your hub's state store to `defineConfig`. This example uses a managed Cloudflare store. Choose a unique Worker name in your account and add `.env` to `.gitignore` before deploying.

::code-group

```ts [notation.config.ts]
import * as cloudflare from "@notation/cloudflare/services";
import { defineConfig } from "@notation/core/config";
import { secrets } from "@notation/std/stateless";

export default defineConfig({
  app: "acme-factory",
  state: cloudflare.stateStore({
    name: "acme-factory-hub-state",
    token: new secrets.Dotenv("hub-state-token", {
      config: { path: ".env", key: "NOTATION_STATE_TOKEN" },
    }),
  }),
  entry: "factory.infra.ts",
  defaultStage: "prod",
});
```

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

new cloudflare.Deployer("deployer", {
  router,
  vault,
  accounts: [claudeAccount],
});
```

::

Start Docker on the machine deploying the hub. The first deploy builds the hub's private Node image locally. Cloudflare builds the outpost images.

Generate a Claude OAuth token with `claude setup-token`, export your Cloudflare and Claude credentials, and deploy the hub:

```bash [Terminal]
export CLOUDFLARE_ACCOUNT_ID="your-cloudflare-account-id"
export CLOUDFLARE_API_TOKEN="your-cloudflare-api-token"
export CLAUDE_CODE_OAUTH_TOKEN="your-claude-oauth-token"
factory infra up
```

On the first deploy, Notation creates the hub's state store and saves `NOTATION_STATE_TOKEN` in `.env`. Commit the verified store URL in `notation.config.ts`. Keep the token private and back it up. Factory creates a separate [outpost store](./cloudflare.md#outpost-state-and-upgrades) for each hub stage.

Factory also opens your browser to confirm the GitHub App and obtain its numeric App ID, then to request a Cloudflare user API token for Workers Builds. See [Cloudflare Provider](./cloudflare.md).

`factory infra up` also prints the router URL. Save it in `factory.config.ts` beside `factory.infra.ts` so the status and replay commands can reach the hub:

```ts [factory.config.ts]
export default {
  router: "https://your-router-url.workers.dev",
};
```

## 2. Declare the repository outpost

In your `acme/webapp` repository, install the outpost packages:

```bash [Terminal]
@pm.dev("@notation/factory @notation/factory-github @notation/factory-claude")
```

Add `.factory/infra.ts` and `.factory/config.ts`, replacing `123456` with the GitHub App ID printed during hub deployment:

::code-group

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
    actions: ["created", "edited"],
    mention: "@claude",
    from: github.collaborators(),
  }),
  worktree: (event) => `issue-${event.issue.number}`,
  agent: coder,
  container: dev,
});
```

```ts [.factory/config.ts]
export default {
  githubApps: { gh: 123456 },
};
```

::

Omitting `image` on `Container` uses Factory's default Debian image and installs Claude Code automatically. Commit and push `.factory/` to the default branch so the deployer can read it:

```bash [Terminal]
git add .factory && git commit -m "Add Factory outpost" && git push
```

## 3. Subscribe the repository

From the root of `acme/webapp`, run `factory repo install`:

```bash [Terminal]
factory repo install
```

`factory repo install` opens GitHub to install the hub's App on `acme/webapp`, then polls until the hub deploys the outpost and records `FACTORY_STATUS` on the repository.

Check outpost status from either repository:

```bash [Terminal]
factory repo status
factory infra status
```

Running `factory infra status` from the hub repository opens your browser to sign in with GitHub. `OperatorAuth` gives the users it lists a role that can read the hub's deploys and deliveries.

## 4. Trigger an agent from GitHub

Open issue `#42` on `acme/webapp` and comment with `@claude`:

```text [GitHub issue #42]
@claude explain how the request handler validates sessions
```

Factory checks that the comment author is a repository collaborator, creates or checks out branch `issue-42` in a container worktree, runs `coder` with the `code` policy token, and posts the response back to issue `#42`.

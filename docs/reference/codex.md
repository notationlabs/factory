# `@notation/factory-codex`

Run Codex CLI with a ChatGPT subscription. Register the login once in the hub's vault. Factory supplies it to containers that list `codex.runtime`.

## Register the account

Create a dedicated login on the machine you deploy the hub from. Use a private directory outside the repository. Keep this profile for Factory so another CLI session cannot refresh the same login.

```bash [Terminal]
login_dir="$HOME/.factory-codex-login"
mkdir -p -m 700 "$login_dir"
CODEX_HOME="$login_dir" codex login -c 'cli_auth_credentials_store="file"'
export CODEX_AUTH_JSON="$(cat "$login_dir/auth.json")"
```

Choose ChatGPT when prompted. Treat the entire file as a secret. Keep it out of version control, logs, and outpost files.

Install `@notation/factory-codex` in the hub. Add the account to the deployer's `accounts` array and deploy the hub with `CODEX_AUTH_JSON` set.

```ts [factory.infra.ts]
import * as codex from "@notation/factory-codex";
import { sources } from "@notation/std/resources";

const codexAuth = new sources.Env("codex-auth", {
  config: { key: "CODEX_AUTH_JSON", track: "scrypt" },
});

const codexAccount = new codex.Account("codex", {
  auth: vault.secret({
    id: "codex-auth",
    value: codexAuth.credentials.value,
  }),
});
```

## Configure the outpost

Add `codex.runtime` to the container that runs the agent. For example, to share a container with Claude Code, include both runtimes.

```ts [.factory/infra.ts]
import { Container } from "@notation/factory";
import * as claude from "@notation/factory-claude";
import * as codex from "@notation/factory-codex";

const dev = new Container("dev", { runtimes: [claude.runtime, codex.runtime] });
const agent = new codex.Agent("codex-coder", { effort: "medium" });
```

Use the container and agent in a [trigger](../core/triggers-and-worktrees.md). This repository accepts `@codex` from collaborators in issues and issue comments.

| Option | Effect |
| :--- | :--- |
| `model` | Selects a model with `--model`. Omit it to use the CLI default. |
| `effort` | Sets `model_reasoning_effort` to `minimal`, `low`, `medium`, `high` or `xhigh`. Choose a level the model supports. |
| `systemPrompt` | Reads a file relative to `.factory/` and puts it before the thread messages on stdin. |
| `commitTrailer` | Ends each commit with this trailer. Without it, Factory removes Codex's own. See [Commit trailers](../core/agents.md#commit-trailers). |
| `files` | Maps home paths to files under `.factory/`. Factory routes `~/.codex/` to the agent's own `CODEX_HOME`. |

## Login refresh and replacement

Codex refreshes its own login. The Cloudflare hub stores the refreshed file separately from transcripts so a fresh container can continue with the latest credentials. While a run or interactive session uses the account, other Codex runs on the same account post a waiting message and wait up to two hours. Close an interactive session to let queued runs proceed.

To replace the login, create a fresh login in another private directory, update `CODEX_AUTH_JSON`, and redeploy the hub. Restart containers that still have the old environment. To revoke access, revoke the login with the provider and remove the account from the hub. See [how Factory coordinates refreshes](../internals/runner-execution.md#account-credentials).

## Container image

The runtime installs the full Linux CLI package in `/opt/codex` and links `/usr/local/bin/codex` to its entry point. The image build checks that `codex-code-mode-host` and `codex-exec-server` both start. If an older image reports a missing helper, update the hub's `@notation/factory-codex` package and deploy the hub to rebuild the outpost image.

## Runs and follow-ups

Factory reads the model and reasoning effort from the latest `turn_context` entry for the current run. The final reply shows these settings even when you let the CLI choose them. Codex omits the model from its progress events, so it only appears in the final footer.

Factory sets `allow_login_shell=false`, so Codex runs commands with the container's `PATH`. A login shell resets `PATH`, which would drop the `gh` and `git` that Factory puts first on it.

Factory passes `--dangerously-bypass-approvals-and-sandbox` to both `codex exec --json` and `codex resume`. The container provides isolation. Codex can write to the bare Git clone outside the worktree, push commits and run `gh` without prompting. Only let trusted users trigger runs. Codex sends commentary to the progress comment and the completed answer to the thread. Later mentions resume the thread by ID. Use [`factory container resume`](./cli.md#factory-container-factory-container-resume) to open it interactively.

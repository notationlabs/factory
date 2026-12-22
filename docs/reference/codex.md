# `@notation/factory-codex`

Run Codex CLI with a ChatGPT subscription. The hub installs Codex in the container image. An operator signs in directly on each running instance.

## Register the runtime

Install `@notation/factory-codex` in the hub and add the account to the deployer's `accounts` array.

```ts [factory.infra.ts]
import * as codex from "@notation/factory-codex";

const codexAccount = new codex.Account("codex");
```

The account registers the installer and runner without sending credentials to the hub.

## Configure the outpost

```ts [.factory/infra.ts]
import { Container } from "@notation/factory";
import * as codex from "@notation/factory-codex";

const container = new Container("codex", { runtimes: [codex.runtime] });
const agent = new codex.Agent("codex-coder", { effort: "medium" });
```

Use this container and agent in a [trigger](../core/triggers-and-worktrees.md). Restrict triggers to trusted collaborators. Code running as the container user can read the login file. Keep other runtimes in separate containers and review untrusted code before running it.

| Option | Effect |
| :--- | :--- |
| `model` | Selects a model with `--model`. Omit it to use the CLI default. |
| `effort` | Sets `model_reasoning_effort` to `minimal`, `low`, `medium`, `high` or `xhigh`. Choose a level the model supports. |
| `systemPrompt` | Reads a file relative to `.factory/` and puts it before the thread messages on stdin. |
| `files` | Maps home paths to files under `.factory/`. Factory routes `~/.codex/` to the agent's own `CODEX_HOME`. |

## Sign in

For this repository's issue 42, run the following command from the checkout. Replace `42` with the issue number.

```bash [Terminal]
factory container ssh --container codex --branch issue-42 -- \
  sh -c 'export CODEX_HOME=/data/agents/codex-coder/.codex && mkdir -p "$CODEX_HOME" && codex login --device-auth'
```

Follow the instructions in your terminal to sign in to ChatGPT. Keep the device code private. Once the command exits, mention `@codex` in the issue. If you already tried before signing in, post a new mention.

Each issue runs on its own instance. Sign in again when Factory replaces an instance. Factory archives the thread's transcript under `CODEX_HOME/sessions` and leaves `auth.json` on the instance. Never commit it or put it in the outpost's `files` map. See [OpenAI's guidance on automation](https://developers.openai.com/codex/noninteractive/).

## Runs and follow-ups

Factory runs `codex exec --json --sandbox workspace-write`. Commands that require network access or writes outside the workspace can fail in this sandbox. Codex sends commentary to the progress comment and the completed answer to the thread. Later mentions resume the thread by ID. Use [`factory container resume`](./cli.md#factory-container-resume) to open it interactively.

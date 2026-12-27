# `@notation/factory-claude`

Runs Anthropic Claude Code agents inside Notation Factory containers.

## Exports

| Export | Purpose |
| :--- | :--- |
| `Account` | Hub class binding a vault secret as `CLAUDE_CODE_OAUTH_TOKEN` |
| `Agent` | Outpost class configuring a Claude agent using `claude.runtime` |
| `runtime` | Runtime object installing Claude Code in images and executing `claude -p` |

## `Account`

```ts [factory.infra.ts]
const claudeAccount = new claude.Account("claude", {
  auth: vault.secret({
    id: "claude-oauth-token",
    value: claudeToken.credentials.value,
  }),
});
```

Takes `{ auth: VaultSecret }` and exposes `{ CLAUDE_CODE_OAUTH_TOKEN: auth }` to containers listed under `deployer.accounts`.

## `Agent`

```ts [.factory/infra.ts]
const coder = new claude.Agent("coder", {
  model: "claude-opus-5-5",
  effort: "high",
  systemPrompt: "./prompts/coder.md",
  settings: { cleanupPeriodDays: 30 },
  files: { "~/.claude/CLAUDE.md": "./CLAUDE.md" },
});
```

| Option | Details |
| :--- | :--- |
| `model` | Required model string passed to `--model` |
| `effort` | Optional reasoning effort: `"low"`, `"medium"`, `"high"`, `"xhigh"`, or `"max"` |
| `systemPrompt` | Optional `.factory/`-relative file appended with `--append-system-prompt` |
| `commitTrailer` | Optional trailer that ends each commit the agent makes, such as `"Co-authored-by: Acme Bot <bot@acme.com>"`; see [Commit trailers](../core/agents.md#commit-trailers) |
| `settings` | Optional JSON object passed via `--settings` |
| `files` | Optional map of `~/...` destinations to `.factory/`-relative source files |

## Runtime behavior

| Setting | Value |
| :--- | :--- |
| Installer script | `https://claude.ai/install.sh` run as `root` |
| Binary path | `/usr/local/bin/claude` |
| Command flags | `-p --output-format stream-json --verbose --dangerously-skip-permissions` |
| Config directory | `CLAUDE_CONFIG_DIR` set to `/data/agents/<agent>/.claude` |
| Environment | `DISABLE_AUTOUPDATER=1`, `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0` unless the container sets it, and `CLAUDE_ENV_FILE` exporting `CLAUDE_CODE_OAUTH_TOKEN` |
| Tracked home file | `.claude.json` inside `CLAUDE_CONFIG_DIR` |
| Session resume | `--resume <sessionId>`. `--system-prompt-snapshot off` makes a resumed session use the current system prompt rather than the one from its first run |
| Interactive resume | `claude --resume <sessionId>` with the agent's `--model`, `--effort` and `--settings`, and `--system-prompt-snapshot off`. The agent's own `systemPrompt` goes in `--append-system-prompt`, without the runner's headless prompt. Before it starts, the runtime sets `hasCompletedOnboarding`, a `theme` of `auto`, which matches the terminal, when there is none, and the worktree's `hasTrustDialogAccepted` in the agent's `.claude.json`, so the CLI doesn't ask for a theme or whether to trust the folder after the container has slept. `factory container resume` runs it in the session's worktree |
| Transcript persistence | `projects` directory across container sleeps |
| Reply footer stats | CLI version, context used and context window, turns, and cost |

## Background work

An agent can run subagents and shell commands in the background. The run continues until they end, and then the agent gets another turn. The reply is the last message that has text. If the last turn fails, the run fails. In a job, the last turn must have the verdict, or the runner asks the agent for it again.

A background subagent has to wait for the commands that it starts. If it ends before they do, Claude Code can stop them when the run ends.

These limits apply:

| Background work | Limit |
| :--- | :--- |
| Subagents | The container's [`runTimeout`](../core/containers.md#declaring-a-container). Claude Code's own limit is 10 minutes after the agent's last turn, and Factory turns it off with `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0` |
| Shell commands in the background | 10 minutes, or the `timeout` that the agent gives the command, up to 2 hours. A command that reaches its limit in the foreground moves to the background, and gets a further 10 minutes. To raise the default, set `BASH_DEFAULT_TIMEOUT_MS` above `600000`, which also raises the default for commands in the foreground |

A dev server that the agent leaves running in the background delays the reply until the server reaches its limit. Tell the agent to stop it before it replies.

To turn off background subagents and commands, set `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` in the agent's `settings`:

```ts
settings: { env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" } }
```

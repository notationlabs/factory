# `@notation/factory-cursor`

Runs Cursor Agent CLI inside Notation Factory containers.

## Exports

| Export | Purpose |
| :--- | :--- |
| `Account` | Hub class binding a vault secret as `CURSOR_API_KEY` |
| `Agent` | Outpost class configuring a Cursor agent using `cursor.runtime` |
| `runtime` | Runtime object installing Cursor Agent in images and executing `agent -p` |

## `Account`

```ts [factory.infra.ts]
const cursorAccount = new cursor.Account("cursor", {
  auth: vault.secret({
    id: "cursor-api-key",
    value: cursorKey.credentials.value,
  }),
});
```

Takes `{ auth: VaultSecret }` and exposes `{ CURSOR_API_KEY: auth }` to containers listed under `deployer.accounts`.

## `Agent`

```ts [.factory/infra.ts]
const coder = new cursor.Agent("cursor-coder", {
  model: "grok-4.7-medium-fast",
  mode: "plan",
  systemPrompt: "./prompts/reviewer.md",
  settings: { permissions: { deny: ["Shell(rm *)"] } },
  files: { "~/.cursor/rules": "./rules" },
});
```

| Option | Details |
| :--- | :--- |
| `model` | Required model string passed to `--model` |
| `mode` | Optional mode `"plan"` or `"ask"`; omit for default edit and command execution |
| `systemPrompt` | Optional `.factory/`-relative file prepended to `stdin` before thread messages |
| `commitTrailer` | Optional trailer that ends each commit the agent makes, such as `"Co-authored-by: Acme Bot <bot@acme.com>"`; see [Commit trailers](../core/agents.md#commit-trailers) |
| `settings` | Optional object merged into `/data/agents/<agent>/.cursor/cli-config.json` |
| `files` | Optional map of `~/...` destinations to `.factory/`-relative source files |

## Runtime behavior

| Setting | Value |
| :--- | :--- |
| Installer script | `https://cursor.com/install` run as `root` |
| Install directory | `/opt/cursor-agent` linked to `/usr/local/bin/agent` |
| Command flags | `-p --output-format stream-json --force --trust --sandbox disabled --disable-auto-update` |
| Config directory | `CURSOR_CONFIG_DIR` set to `/data/agents/<agent>/.cursor` |
| Session resume | `--resume <sessionId>` |
| Interactive resume | `agent --resume <sessionId>` with the agent's `--model` and `--mode`. The runner merges the agent's `settings` into `cli-config.json` first. `factory container resume` runs it in the session's worktree |
| Transcript persistence | `chats` directory across container sleeps |
| Reply footer stats | None. The CLI's output has no version, turns, cost or context |

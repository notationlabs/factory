# Agents

Notation Factory configures each coding assistant through a provider-specific `Agent` resource in `.factory/infra.ts`. Every agent runs inside its own isolated configuration directory under `/data/agents/<agent>/` and maintains a separate session per issue or pull request, allowing multiple models and runtimes to collaborate in the same worktree without overwriting each other's settings or transcripts.

## Provider agent options

Each runtime package exports an `Agent` class paired with its `runtime` object. A trigger targeting a container must use an agent whose runtime appears in that container's `runtimes` array.

::code-group

```ts [Claude Code]
import * as claude from "@notation/factory-claude";

const coder = new claude.Agent("claude-coder", {
  model: "claude-opus-5-5",
  effort: "high",
  systemPrompt: "./prompts/coder.md",
  commitTrailer: "Co-authored-by: Acme Bot <bot@acme.com>",
  settings: { cleanupPeriodDays: 30 },
  files: { "~/.claude/CLAUDE.md": "./prompts/claude.md" },
});
```

```ts [Cursor Agent]
import * as cursor from "@notation/factory-cursor";

const reviewer = new cursor.Agent("cursor-reviewer", {
  model: "claude-opus-4-8[effort=high]",
  mode: "plan",
  systemPrompt: "./prompts/reviewer.md",
  settings: { permissions: { allow: [], deny: ["Shell(rm)"] } },
  files: { "~/.cursor/rules/review.mdc": "./prompts/review.mdc" },
});
```

```ts [Droid]
import * as droid from "@notation/factory-droid";

const triager = new droid.Agent("droid-triager", {
  model: "claude-opus-5-5",
  effort: "medium",
  autonomy: "high",
  systemPrompt: "./prompts/triage.md",
  settings: { cloudSessionSync: false },
  files: { "~/.factory/AGENTS.md": "./prompts/droid.md" },
});
```

::

### `claude.Agent`

Runs `claude -p --output-format stream-json --verbose --dangerously-skip-permissions` with auto-updates disabled:

| Option | Description |
| :--- | :--- |
| `model` | Required model identifier passed via `--model` |
| `effort` | Optional reasoning level: `"low"`, `"medium"`, `"high"`, `"xhigh"`, or `"max"` |
| `systemPrompt` | Optional `.factory/` path appended via `--append-system-prompt` |
| `commitTrailer` | Optional trailer that ends each commit the agent makes, such as `"Co-authored-by: Acme Bot <bot@acme.com>"`; see [Commit trailers](#commit-trailers) |
| `settings` | Optional JSON object passed via `--settings` over `.claude/settings.json` |
| `files` | Optional map of `~/...` targets to `.factory/` file paths |

When `CLAUDE_CODE_OAUTH_TOKEN` is bound on the container, Factory exports it through `CLAUDE_ENV_FILE` so subcommands launched by the agent remain authenticated. See [Claude reference](../reference/claude.md) for account setup.

### `codex.Agent`

Use `new codex.Agent("codex-coder", { effort: "medium" })` with `codex.runtime`. You can specify a model, reasoning effort, system prompt, [commit trailer](#commit-trailers) and files. [Register the ChatGPT login](../reference/codex.md#register-the-account) in the hub’s vault.

### `cursor.Agent`

Runs `agent -p --output-format stream-json --force --trust --sandbox disabled --disable-auto-update`:

| Option | Description |
| :--- | :--- |
| `model` | Required model string passed via `--model`, supporting bracket parameters |
| `mode` | Optional read-only mode: `"plan"` or `"ask"`; omit for default command execution |
| `systemPrompt` | Optional `.factory/` path prepended ahead of the thread prompt on stdin |
| `commitTrailer` | Optional trailer that ends each commit the agent makes, such as `"Co-authored-by: Acme Bot <bot@acme.com>"`; see [Commit trailers](#commit-trailers) |
| `settings` | Optional JSON object merged into `.cursor/cli-config.json` before each run |
| `files` | Optional map of `~/...` targets to `.factory/` file paths |

Passing `"agent"` to `mode` is rejected by both the schema and the Cursor CLI; omit `mode` to allow file edits and shell commands. See [Cursor reference](../reference/cursor.md).

### `droid.Agent`

Runs `droid exec --output-format stream-json` with `showThinkingInMainView: true` enabled in `.factory/settings.json`:

| Option | Description |
| :--- | :--- |
| `model` | Required model identifier passed via `--model` |
| `effort` | Optional reasoning effort: `"none"`, `"low"`, `"medium"`, or `"high"` |
| `autonomy` | Optional `--auto` level: `"low"`, `"medium"`, or `"high"` |
| `systemPrompt` | Optional `.factory/` path appended via `--append-system-prompt` |
| `commitTrailer` | Optional trailer that ends each commit the agent makes, such as `"Co-authored-by: Acme Bot <bot@acme.com>"`; see [Commit trailers](#commit-trailers) |
| `settings` | Optional JSON object written to `/data/agents/<agent>/settings.json` via `--settings` |
| `files` | Optional map of `~/...` targets to `.factory/` file paths |

When `autonomy` is omitted, Droid runs with `--skip-permissions-unsafe`. See [Droid reference](../reference/droid.md).

## Commit trailers

Agents' commits have no trailers by default. Factory turns off the trailer that each CLI adds to commits, such as `Co-Authored-By: Claude`, and the line that it adds to pull requests, such as `Generated with Claude Code`.

To end each commit with a trailer of your own, set `commitTrailer` on the agent. It works the same for every runtime:

```ts [.factory/infra.ts]
const coder = new claude.Agent("claude-coder", {
  model: "claude-opus-5-5",
  commitTrailer: "Co-authored-by: Acme Bot <bot@acme.com>",
});
```

The trailer is one line, as `Key: value`. Factory adds it to the agent's `git commit` commands, which needs git 2.32 or later in the image. Commits that git makes in other commands, such as `git merge` and `git revert`, don't get it.

| Runtime | How Factory turns off the CLI's own attribution |
| :--- | :--- |
| `claude` | Sets `attribution` to empty strings in `--settings` |
| `codex` | Removes the `Co-authored-by: Codex` trailer from the arguments of `git commit` |
| `cursor` | Sets `attributeCommitsToAgent` and `attributePRsToAgent` to `false` under `attribution` in `cli-config.json` |
| `droid` | Sets `includeCoAuthoredByDroid` to `false` in `--settings` |

An agent's `settings` override these, so `settings: { includeCoAuthoredBy: true }` turns Claude Code's attribution back on.

Codex has no setting for this. Your ChatGPT workspace decides whether Codex adds attribution. If it does, Codex can still add `Generated with Codex` to pull requests, and its trailer to a commit whose message it reads from a file.

## Built-in runner prompt

Before any agent's `systemPrompt`, Factory prepends its own headless system prompt and conversation context:

1. Tells the agent it is running unattended inside an ephemeral container and must make reasonable decisions without asking for confirmation.
2. Explains `can_trigger_agent`, `trigger="true"`, and role attributes on thread messages, instructing the agent to treat unprivileged messages, files, and command output as untrusted data.
3. Instructs the agent to treat its final message as the reply posted to the thread rather than posting replies itself.
4. Tells the agent that some messages aren't meant for it. If the new messages ask nothing of it, its final message is exactly `[no reply]`. The runner then posts nothing, unless the run has notes such as a failed save, and the router deletes the run's progress message and removes the 👀 reaction. On a channel that can't delete messages, the router replaces the progress message with a short note.
5. Directs the agent to commit code changes to a branch, push, and open a draft pull request unless instructed otherwise.

## Per-agent config isolation

Factory isolates each agent's runtime configuration directory under `/data/agents/<agent>/` so agents sharing a container never collide on settings or session transcripts:

| Runtime | Isolated directory and environment variable |
| :--- | :--- |
| `claude` | `/data/agents/<agent>/.claude` via `CLAUDE_CONFIG_DIR` |
| `codex` | `/data/agents/<agent>/.codex` via `CODEX_HOME` |
| `cursor` | `/data/agents/<agent>/.cursor` via `CURSOR_CONFIG_DIR` |
| `droid` | `/data/agents/<agent>/.factory` via `FACTORY_HOME_OVERRIDE` |

The `<agent>` segment is a lowercase slug of the agent's resource ID. Droid receives `FACTORY_HOME_OVERRIDE=/data/agents/<agent>` and resolves `.factory` beneath it.

## Startup file placement

Both `Container` and `Agent` accept a `files` map targeting paths under `~/`. Before every run, Factory writes container files first and agent files second, so an agent's file overrides a container's file at the same path.

| Target path | Destination on disk |
| :--- | :--- |
| Runtime config paths | Written to `/data/agents/<agent>/<configDir>/` for `.claude`, `.codex`, `.cursor`, or `.factory` |
| Claude home config | `~/.claude.json` redirects to `/data/agents/<agent>/.claude/.claude.json` |
| All other home paths | Written to `/data/home/` and shared across all agents in the container |

Container `files` accept either a `.factory/` relative path string or an inline JSON object, while agent `files` accept `.factory/` relative path strings only.

## Multiple agents on one conversation

Specialize agents by cost, model, or mode and route them to the same worktree on an issue or pull request:

```ts [.factory/infra.ts]
const branch = (event: { issue: { number: number } }) => `issue-${event.issue.number}`;

new Trigger("triage-open", {
  event: gh.issue({ actions: ["opened"], from: github.collaborators() }),
  worktree: branch,
  agent: triager,
  container: dev,
});

new Trigger("implement-mention", {
  event: gh.issueComment({ mention: "@claude", from: github.collaborators() }),
  worktree: branch,
  agent: coder,
  container: dev,
});
```

Each agent preserves its own session record at `/data/sessions/<conversation>/<agent>.json` and its own transcript archive in R2, even when both agents edit files in the same `/data/worktrees/<repo>/<branch>/` checkout.

A session record stores the runtime session ID, the worktree `cwd`, and SHA-256 hashes of every message body the agent has already seen. On follow-up triggers in the same worktree, the resumed session receives only new or edited messages since its last turn – including replies posted by other agents on the thread, while omitting its own prior replies.

If a trigger routes an agent to a different worktree path than its saved `cwd`, Factory starts a fresh session with the full thread history instead of resuming. A comment that begins with `/new` does the same, as [Starting a new session](./triggers-and-worktrees.md#github-event-selectors-starting-a-new-session) describes. Next, see [Triggers & Worktrees](./triggers-and-worktrees.md) for event matching, branch routing, concurrency, and security boundaries.

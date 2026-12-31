# Agent Runtimes

An agent runtime plugin integrates a coding agent CLI into Notation Factory across `Account`, `Agent`, and `runtime` exports. Together they handle hub secret injection, outpost agent settings, container installation, and headless execution via `RuntimeRunner`.

## `Runtime`, `Account`, and `Agent`

A `Runtime` object in `packages/factory/contracts/outpost.ts` defines three fields:

| Field | Purpose |
| :--- | :--- |
| `id` | Unique runtime identifier such as `"claude"` or `"droid"`, checked during outpost validation and dispatch |
| `setup` | Root shell script executed during `Dockerfile` image builds to install the CLI globally |
| `runner` | TypeScript source string loaded at container boot, exporting a default `RuntimeRunner` |

`Account` in `contracts/hub.ts` maps container environment variable names to `VaultSecret` bindings via `secrets`.

`Agent` in `contracts/outpost.ts` extends `OutpostGroup` to set its runtime and write settings into the outpost's `agents` map.

Read setup scripts and runner source lazily via getters on `runtime`. That prevents filesystem errors when an outpost isolate imports the plugin package and reads only `runtime.id`.

## Writing `setup.sh`

During container builds in `packages/cloudflare/workers/outpost-source.ts`, the deployer runs `setup` scripts as root before switching to the non-root `factory` user whose home directory is `/data/home`:

- Install prerequisites such as `curl`, `ca-certificates`, and `procps` only if missing so custom Dockerfiles stay fast.
- Install or symlink the agent binary into a global `PATH` directory such as `/usr/local/bin` with world-read and execute permissions for `factory`, rather than `/root/.local/bin`.
- Clean up `/root/.local` or auth state left by installers.

## Implementing `RuntimeRunner`

The container runner loads `runtimes/<id>.ts` dynamically without `node_modules`. Restrict `RuntimeRunner` implementations to Node built-ins and type-only `@notation/factory` imports:

| Member | Behavior |
| :--- | :--- |
| `command` | Required; CLI executable name verified on `PATH` |
| `name` | Required; display name shown in error messages |
| `configDir` | Required; relative config dotdir such as `".claude"` persisted across sleeps |
| `credential` | Optional. For a CLI that refreshes its login, set `env` to the account secret’s environment variable, `file` to the path under the config directory and `valid` to a function that checks the file contents. The [Cloudflare hub](../internals/runner-execution.md#account-credentials) coordinates access across containers. |
| `commitTrailer` | Optional; the exact trailer that the CLI adds to commits, if the CLI has no setting to turn it off. The runner removes it. If the CLI has a setting, turn off its commit trailer and pull request line in `args` and `interactive`, and let the agent's own settings override that. The runner adds the agent's [`commitTrailer`](../core/agents.md#commit-trailers) for every runtime |
| `transcriptSettings` | Optional. Read the model and effort for the final footer from the session transcript. The runner passes the transcript directory, session ID and run start time in Unix milliseconds. Ignore turns from earlier runs. |
| `transcriptPaths` | Optional. Return the session’s paths relative to the transcript directory when the CLI uses a different layout, such as dated rollout files. |
| `transcripts` | Required; transcript subdirectory relative to `configDir`, such as `"projects"` |
| `configEnv` | Recommended; returns env vars pointing the CLI at `/data/agents/<agent>/<configDir>` |
| `homeFiles` | Optional; home filenames such as `[".claude.json"]` mirrored into `configDir` |
| `args` | Required; builds CLI flags for print mode, permissions, model, and system prompt |
| `input` | Optional; overrides stdin payload when the CLI lacks a system prompt flag |
| `resume` | Required; returns extra CLI arguments to resume a saved session ID |
| `compact` | Optional; `compact(run, context, sessionId, focus?)` resolves to the call that compacts a session. See [Compacting a session](#implementing-runtimerunner-compacting-a-session). Without it, the runner replies that the runtime can't compact |
| `interactive` | Optional; `interactive(sessionId, agent, { cwd, dataDir, configDir, systemPrompt? })` returns `{ argv, env? }`, or a promise of it: the command that opens the CLI's interactive interface on a session ID, for `factory container resume`. Pass the agent's model, effort and settings as `args` does, where the interactive CLI takes them. `systemPrompt` is the agent's own `systemPrompt` from `.factory/`, without the runner's prompt, which is for headless runs. The runner runs the command in the session's worktree with `configEnv`. Without it, `resume` fails with a message that names the runtime |
| `parse` | Required; extracts `result`, `isError`, `sessionId`, and optional `stats` from final stdout. If the CLI's last turn had no text, it can return an earlier turn's `result` with `earlier: true`. Without `finished`, the runner also calls it on each stdout line, and stops the CLI 30 seconds after a line it returns a result for |
| `finished` | Optional; for a CLI that can keep working after it writes a result. The runner calls it once for each run. It returns a function that takes each stdout line and returns whether the CLI has finished its work. The runner stops the CLI 30 seconds after it has finished, unless a later line shows that it's working again |
| `message` | Optional; parses an NDJSON stdout line into streaming assistant text |
| `model` | Optional; parses an NDJSON stdout line into the active model identifier |
| `session` | Optional; returns the session ID from an NDJSON stdout line. The runner needs it to save a new session during the run |
| `tools` | Optional; returns the tool calls on an NDJSON stdout line as `{ name, input }` objects. The runner logs them |
| `env` | Optional; extra process environment variables such as `DISABLE_AUTOUPDATER` |

The runner writes `prompt`, or the return value of `input`, to `stdin` rather than passing it as a CLI flag so long threads never hit OS `ARG_MAX` limits.

### Reporting a usage limit

When a turn fails because the account has run out of usage, return `isError: true` and `usageLimit: { resetsAt }` from `parse`. Use milliseconds since the Unix epoch. Return `usageLimit: {}` if the CLI gives no reset time. Include the session ID when available so [jobs can resume](../core/jobs.md#when-an-account-runs-out-of-usage). Leave out `usageLimit` for warnings, temporary throttling and login errors.

### Compacting a session

`compact` resolves to a `CompactCall`, which replaces `args`, `input` and `parse` for a run whose message begins with `/compact`:

```ts
type CompactCall = {
  args: string[];
  /** Written to the CLI's stdin, which the runner then closes. */
  input: string;
  /** Keeps stdin open. Returns what to write after a line of output, or null to close stdin. */
  respond?(line: string): string | null | undefined;
  parse(stdout: string): RuntimeOutput | undefined;
};
```

Leave out `respond` if the CLI takes the command as a prompt, as Claude Code does. Use it to answer a CLI that compacts only over JSON-RPC, as Codex and Droid do.

When the CLI has compacted the session, `parse` returns `compaction`, with the context's size in tokens as `before` and `after`, and a `note` for the reply. Each field is optional. If the CLI had nothing to compact, leave out `compaction`, and the runner replies with `result`.

### Run stats

`parse` can return `stats`, a `RunStats` object, for the footer that the router adds to the run's final reply. Every field is optional. Leave out what the CLI doesn't report, and the footer leaves out the matching row:

```ts
type RunStats = {
  /** The runtime CLI's version. */
  version?: string;
  /** The tokens in the context window at the end of the run. */
  contextUsed?: number;
  /** The model's context window, in tokens. */
  contextWindow?: number;
  turns?: number;
  costUsd?: number;
};
```

The runner adds the runtime's `name`, the model that `model` read, the worktree's commit and the run's duration.

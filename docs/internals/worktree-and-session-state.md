# Worktrees & Session State

Notation Factory containers use ephemeral `/data` disks that vanish whenever Cloudflare sleeps the instance. Every 60 seconds during a run, and again when it ends, `perform` (`packages/factory/runner/index.ts`) snapshots modified worktrees as incremental git bundles and archives per-agent transcript directories to R2 through `http://state.factory`.

```mermaid [Runner state persistence flow]
sequenceDiagram
  participant Runner as Runner (/data)
  participant Proxy as OutpostContainer (state.factory)
  participant Deployer as DeployerWorker (RPC)
  participant R2 as Hub R2 Bucket

  Runner->>Proxy: GET /worktrees/<branch>.bundle
  Proxy->>Deployer: getState(containerId, key)
  Deployer->>R2: get(outposts/<id>/<key>)
  Note over Runner: Run agent CLI in worktree
  Runner->>Proxy: PUT /worktrees/<branch>.bundle + sessions/*.tar.gz
  Proxy->>Deployer: putState(containerId, key, stream)
  Deployer->>R2: put(outposts/<id>/<key>)
```

## Container storage proxy (`state.factory`)

Outpost containers do not hold R2 credentials. Instead, `OutpostContainer.outboundByHost` in `packages/cloudflare/workers/outpost.ts` intercepts requests to `http://state.factory/<key>` via `@cloudflare/containers`.

The proxy validates keys against path traversal and forwards reads and streams to `DeployerWorker` under the `outposts/<containerId>/<key>` prefix. `<containerId>` is the same for all instances of a container.

### Which keys an instance can use

`allowsState` in `packages/cloudflare/workers/outpost-api.ts` checks each request. It answers 403 for a key that the instance can't use.

| Key | Instance that can use it |
| :--- | :--- |
| `worktrees/<branch>.*` | `worktree:<branch>` |
| `scratch/<conversation>.*` | `scratch:<conversation>` |
| `sessions/<conversation>/<agent>.*` | An instance that took a run of the agent in the conversation, or in which someone resumed the session |
| `jobs/<run>/*` | `job:<run>` can write it. The instance that continues the run can read `checkout.bundle` and `session.tar.gz` |

The check doesn't trust anything that the container sends, apart from the key. `@cloudflare/containers` gives the Worker the Durable Object ID of the container. The Worker compares it with the ID that the instance's name gives. The conversations and agents come from the hub's signed requests. The Durable Object records them under `conversations`, and the name of an instance that someone connects to under `name`, before it hands the run or the connection to the runner.

A session isn't tied to an instance, since triggers with different worktrees can run the same agent in the same conversation. The Durable Object keeps each record for at least 7 days, and deletes older ones when it takes another run. So an instance of a branch can use the sessions of each conversation that recently ran on the branch.

A run that is in progress when the outpost Worker is upgraded can still save its state:

- Cloudflare keeps a Durable Object on its old code while its container runs, but the proxy runs the new code at once. A Durable Object from before version 0.24 doesn't have `stateRecords`, so the proxy asks it for the conversation of the run in progress instead. The Durable Object gets that run's ID from the container, and only looks it up among the runs that it recorded. It can't name the conversation of a session that someone resumed, so that session isn't saved until the container has stopped.
- Records from before version 0.24 don't name the agent. They allow the sessions of all agents in the conversation.

## Git bundle worktree snapshots

The runner stores clones and active checkouts under `/data` using three path layouts:

| Path | Contents |
| :--- | :--- |
| `/data/repos/<slug(repo)>.git` | Bare repository clone updated via `git fetch --prune` |
| `/data/worktrees/<slug(repo)>/<branch>` | Checkout for branch-bound triggers |
| `/data/scratch/<slug(convId)>` | Detached scratch checkout per conversation |

`saveWorktree` runs every 60 seconds while the agent works, and once more when the run ends. It doesn't change the agent's staging area or history:

1. Copies the worktree's index into a temporary `GIT_INDEX_FILE` and runs `git add --all` to capture tracked, modified, and unignored untracked files.
2. Runs `git write-tree`. If the tree and `HEAD` haven't changed since the last save, it stops and uploads nothing.
3. Runs `git commit-tree` on top of `HEAD` to record an ephemeral commit under `refs/factory/worktrees/<branch>` or scratch refs.
4. Runs `git bundle create ... --not --remotes=origin` so the uploaded bundle contains only local commits and uncommitted changes relative to `origin`.

Only one save runs at a time. If a save is still going when the next one is due, the runner skips the next one. The final save waits for any save in progress. `FACTORY_SAVE_INTERVAL_MS` sets the interval.

On a cold container start, `restoreWorktree` fetches the snapshot commit from the bundle, adds the worktree at the parent commit, resets tracked and untracked state via `git read-tree` and `git reset`, and restores upstream tracking.

Gitignored build artifacts such as `node_modules` stay outside snapshot bundles and regenerate on demand.

## `/tmp` snapshots

A container serves one worktree, so the runner saves `/tmp` with it, as a gzip tarball at `worktrees/<branch>.tmp.tar.gz` or `scratch/<conversation>.tmp.tar.gz`. It saves on the same schedule as the worktree, and leaves out its own `factory-*` temporary directories.

Each save first walks `/tmp` and hashes each file's path, size and time. If the hash hasn't changed since the last save, it uploads nothing. If the files add up to more than 512 MiB, it uploads nothing, logs `tmp too big to save`, and records the size in the agent's session as `tmpTooBig`. The agent's next prompt then starts with a `### Note from Factory` section that says `/tmp` wasn't saved. The note is in the prompt, not the system prompt, so the system prompt stays the same and the runtime's prompt cache still applies. An empty `/tmp` is saved as an empty object, since tar can't archive no files. `FACTORY_TMP_SAVE_LIMIT` sets the limit in bytes. A failed save of `/tmp` is logged, and doesn't stop the worktree and session from being saved.

`checkout` restores `/tmp` when the worktree isn't on disk, which means the instance has just started. If the restore fails, the run's reply says that `/tmp` started empty.

## Per-agent config and session persistence

Runtimes that support relocating their configuration directory isolate state per agent ID under `/data/agents/<slug(agent.id)>/<configDir>`:

| Runtime | Config environment variable |
| :--- | :--- |
| `claude` | `CLAUDE_CONFIG_DIR` |
| `codex` | `CODEX_HOME` |
| `cursor` | `CURSOR_CONFIG_DIR` |
| `droid` | `FACTORY_HOME_OVERRIDE` |

Container `files` apply before agent `files`, routing matching home config paths into that isolated directory.

Runner stores session IDs, working directories, and seen message hashes in `/data/sessions/<conv>/<agent>.json`, scoped per agent so distinct runtimes never resume each other's sessions.

Each save uploads that file and a gzip tarball of the transcript files to `sessions/<conv>/<agent>.tar.gz`. It skips the upload if the transcript files haven't changed since the last save.

A new session's ID first appears in the CLI's output, so the runner reads it with the runtime's `session` function. Until then, saves during the run upload only the worktree.

A resumed session is saved the same way, every `SAVE_INTERVAL_MS` while someone has it open with `factory container resume`, and again when they disconnect. See [Container Access](./container-access.md).

Saves during a run keep the `seen` hashes from before the run. If the run is lost, the next run treats the lost run's messages as new and handles them again. The same happens if the run finishes but its final reply never reaches the thread: the runner saves the session again with the old `seen` hashes.

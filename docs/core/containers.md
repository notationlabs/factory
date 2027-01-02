# Containers

Notation Factory runs agents inside per-container Cloudflare Workers backed by persistent state in R2. While an active container sleeps after 10 minutes of idle time and discards its local disk, Factory snapshots worktree git bundles and agent sessions during and after every run so the next wake restores where the conversation left off.

## Declaring a container

Define a `Container` in `.factory/infra.ts` with its runtime dependencies, scoped policies, machine size, and startup files:

```ts [.factory/infra.ts]
const dev = new Container("dev", {
  image: "./Dockerfile",
  instanceType: "standard-2",
  runTimeout: "4h",
  runtimes: [claude.runtime, droid.runtime],
  policies: [code, shared],
  files: {
    "~/.npmrc": "./npmrc",
    "~/.claude/settings.json": { cleanupPeriodDays: 30 },
  },
});
```

| Option | Description |
| :--- | :--- |
| `image` | Dockerfile path relative to `.factory/`, built with `.factory/` as context |
| `instanceType` | Machine size: a provider's size name, or `{ vcpu, memoryMib, diskMb }`; defaults to `"standard-1"` on Cloudflare |
| `runTimeout` | Longest that an agent may take in one run, such as `"45m"` or `"4h"`, and at least 1 minute; defaults to `"2h"`. There is no maximum. A job with `durable` also has [its own `timeout`](./durable-jobs.md#stop-a-job), which defaults to `"24h"` |
| `idleTimeout` | Longest that an agent, or [a command of a job](./jobs.md#steps), may go without any output, such as `"30m"`, and at least 1 minute; defaults to `"2h"`. An agent has no output while it waits for a command, so set this longer than the longest command |
| `runtimes` | List of unique runtime definitions whose credentials and CLIs the container needs. Without any, it can only run the [commands of jobs](./jobs.md#steps-choose-a-container-for-a-step) |
| `policies` | List of policy objects whose short-lived tokens the container may request |
| `files` | Map of `~/...` target paths to `.factory/` file paths or inline JSON objects |

## Instances and worktrees

Each worktree gets its own instance of the container, so work on different worktrees happens in parallel. Within one worktree, the runner handles one run at a time and queues the rest.

`maxInstances` on `cloudflare.Deployer` limits how many instances of a container can be awake at once. It defaults to `5`. An instance with no active run sleeps after `sleepAfter`, which defaults to `"10m"`. The instance of a job's step stops as soon as the step's run ends. Sleeping instances don't count towards the limit.

A new instance starts with an empty disk. It clones the repo and restores the worktree and the agent's session from saved state. See [Persistence across container sleep](#persistence-across-container-sleep).

When the limit is reached, Factory holds a new run until an instance is free. It posts a notice on the thread and checks again every minute. After 30 minutes, it gives up and says so on the thread. Cloudflare gives the same error while it provisions a new image, so the notice mentions both causes.

## Cloudflare instance types

On Cloudflare, `instanceType` selects the container size and defaults to `"standard-1"` when omitted:

| Instance type | Notes |
| :--- | :--- |
| `"lite"` | Smallest available instance size |
| `"basic"` | Lightweight tier above `"lite"` |
| `"standard-1"` | Default instance size when `instanceType` is omitted |
| `"standard-2"` | Mid-tier standard instance |
| `"standard-3"` | High-capacity standard instance |
| `"standard-4"` | Largest standard instance |

Passing any unrecognized instance type fails the outpost deploy.

For a size that the named types don't offer, give the resources instead of a name:

```ts [.factory/infra.ts]
const dev = new Container("dev", {
  instanceType: { vcpu: 2, memoryMib: 10240, diskMb: 16000 },
  runtimes: [claude.runtime],
});
```

| Field | Unit | Cloudflare minimum |
| :--- | :--- | :--- |
| `vcpu` | vCPUs, fractions allowed | `0.0625` |
| `memoryMib` | MiB | `256` |
| `diskMb` | MB | `2000` |

A value under its minimum fails the outpost deploy. The maximums are your account's per-instance limits: by default 4 vCPU, 12 GiB of memory and 20 GB of disk. Cloudflare can raise them on request. A value over your account's limit fails the image build. See [Cloudflare reference](../reference/cloudflare.md) for deployer-level options such as `regions` and `sleepAfter`.

## Default image and custom Dockerfiles

Without `image`, a container uses Factory's default Debian and Bun image, which includes git, the GitHub CLI, jq, ripgrep, curl, and OpenSSH. When using the default image, the hub must declare an `Account` with a setup script for every runtime in `runtimes`.

Repositories that need extra languages, package managers, or system libraries define a custom Debian or Ubuntu Dockerfile and set `image: "./Dockerfile"`:

```dockerfile [.factory/Dockerfile]
FROM node:24-bookworm

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git gh jq openssh-client ripgrep \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g pnpm@11
```

Custom Dockerfiles must be Debian-based or Ubuntu-based because the deployer appends layers using `apt-get` and copies a glibc-linked `bun` binary. If a Dockerfile has multiple stages, Factory appends its layers to the final stage.

## Injected layers and startup

The deployer appends Factory's runtime layers to the end of every Dockerfile – default or custom – before building the image:

1. Switches to `root` and copies `bun` from `oven/bun:1-debian` to `/usr/local/bin/bun`.
2. Installs `ca-certificates` and `git` via `apt-get` if `git` is not already present.
3. Installs `earlyoom` via `apt-get` if it is not already present and the image has `apt-get`.
4. Copies each listed runtime's `setup.sh` into `/tmp/factory-runtimes/`, executes them as `root`, and removes the directory.
5. Creates the `factory` user with home `/data/home` if absent and assigns ownership of `/data`.
6. Stays as `root`, sets `HOME=/data/home` and `WORKDIR /data/home`, and exposes port `8080`.

The outpost Worker overrides the image entrypoint and command. The entrypoint starts as `root`, lowers its OOM score, and becomes the `factory` user. Then it fetches `http://runner.factory/runner.ts` and runs it, and the runner listens on port `8080`. Any user, working directory, home path, entrypoint, or command set in a custom Dockerfile is replaced.

## Memory limits and earlyoom

A container that runs out of memory can stop responding for many minutes before the kernel kills a process. During that time the run can't save its work or reply. To prevent this, the runner starts [earlyoom](https://github.com/rfjakob/earlyoom). When less than 10% of memory is available, earlyoom kills the process with the highest OOM score.

The runner has a lower OOM score than any other process, so earlyoom kills another process first. The agent's processes and the processes that other users start, such as Docker's containers, have the same score, so earlyoom kills whichever of them uses the most memory. The run's reply then ends with a note:

> earlyoom stopped `tsc` (3.1 GiB) because the container was out of memory.

earlyoom also logs a memory report every 60 seconds. If the image has no `apt-get`, Factory can't install earlyoom, and the runner works without it.

### Node's heap limit

Factory doesn't set `NODE_OPTIONS`. If a Node tool in your repo needs a different heap limit, set it in the container's Dockerfile:

```dockerfile [.factory/Dockerfile]
ENV NODE_OPTIONS=--max-old-space-size=4096
```

The value is in MiB. It applies to each Node process separately, so leave room for everything else in the container.

## Lost runs

When Cloudflare stops a container during a run, the runner stops the agent and saves the run's worktree and session. It then tells the router, which restarts the run in a new container 30 seconds later. Meanwhile the run's status message says that the container is restarting. The new run resumes the agent's session, and its progress replaces that message. If the same run's container stops 3 times in a row, the router marks the run lost instead.

The router expects a heartbeat from each run every minute. If a run sends none for 5 minutes, for example because its container crashed, the router marks the run lost. The router replaces a lost run's status message with a notice that has a restart link.

The restart link asks you to sign in with GitHub and checks that you are in the trigger's `from`. It then starts the run again from its last save. The link works for 7 days. You can also mention the agent again.

A restarted run always replies. A run can finish its work and then fail to post its reply, for example when GitHub is down. The runner tries the reply up to 5 times. If none of them works, the run's messages count as unread again, and the restarted run is told that its last reply never reached the thread.

If the container recovers, the runner stops the old run so that it doesn't hold up the new one.

## Image builds and commit checks

A deploy builds a container's image again when one of these changes:

- The container's Dockerfile, or a file in `.factory/` that the Dockerfile copies.
- The container's `runtimes`, `image` or `instanceType`.
- The hub's settings for containers, or the version of Factory that the hub runs.

Other changes in `.factory/`, such as a new prompt or an edited workflow, take effect without a build.

Factory reads the sources of `COPY` and `ADD` to find the files that an image depends on. To avoid builds that you don't need, copy only the files that the image uses. With `COPY . .`, every change in `.factory/` builds the image again. Factory can't see the `ONBUILD` instructions of a base image, so it doesn't notice changes to files that only those copy.

A build also installs the latest version of each runtime's CLI and of the image's packages. To get newer versions without another change, edit a comment in the Dockerfile.

When a container's image needs a build, the deployer pushes a root commit to a Cloudflare Artifacts repository and triggers Workers Builds.

Each container build reports progress on the pushed GitHub commit as a check named `factory/build <container>`, such as `factory/build dev`:

| Check state | Meaning |
| :--- | :--- |
| `queued` | Deployer pushed container source to its Artifacts repository |
| `in_progress` | Workers Builds started building, or the deployer is about to start a failed build again; details link to the Cloudflare build log |
| `success` | Image built and the container's outpost Worker deployed |
| `failure` | Build failed twice, or timed out after 2 hours; next push rebuilds automatically |
| `cancelled` | Build was cancelled; next push rebuilds automatically |

If Docker times out waiting for response headers from the registry during a push, Factory retries the push after 30, 60 and 120 seconds. Docker reuses the same image and skips layers the registry has already stored.

When a build fails or is terminated, the deployer waits 2 minutes and starts it once more. The deployer skips the retry if a newer source has been pushed, because that source is already building. If the second build also fails, the check reports `failure`.

After each build, the deployer deletes the container's old images from Cloudflare's registry. It keeps the three newest and the one that's running. Cloudflare limits an account's images to 50 GB by default, and builds fail once they reach it. The deployer doesn't delete the images of a removed container, or images that other projects pushed. Delete those with `wrangler containers images delete <image>:<tag>`.

If an event triggers a run before the outpost Worker has deployed with the requested runtime, the router posts `> Booting container \`<container>\`...` on the thread and polls every 30 seconds for up to 3 hours before failing.

### Rollouts

Cloudflare starts to replace a container's instances once the new image is built. It leaves an instance alone for the first 13 hours after the instance starts, which is longer than a run can take with a `runTimeout` of up to 12 hours. So such a run in a new instance, such as a step of a job, finishes on the image that it started with. An instance that has been awake for longer can be replaced during a run. The run then [resumes in a new container](#lost-runs), but a step of a job starts again without its work. If your jobs have a longer `runTimeout`, avoid deploys that change their image while they run.

An instance that stays awake keeps its old image. It gets the new one after it sleeps and wakes.

Cloudflare can also start an instance on the previous image for a while after the build check succeeds. If the running image lacks the requested runtime, the Worker posts a waiting message. It stops the instance once no other run or connection uses it, and tries again every minute for up to 30 minutes. If the image's build failed or was cancelled, it stops waiting and replies with a link to the build's log. Runs that need a runtime already in the image can start immediately.

## GitHub policies and token refresh

Containers never hold the hub's GitHub App private key. Declare `github.Policy` objects to grant 1-hour installation tokens scoped to a repository and specific permissions:

```ts [.factory/infra.ts]
const code = new github.Policy("code", {
  permissions: { contents: "write", pull_requests: "write" },
});

const shared = new github.Policy("shared", {
  repo: "acme/shared-types",
  permissions: { contents: "read" },
});
```

| Policy field | Description |
| :--- | :--- |
| `repo` | Target `owner/name` repository; defaults to the outpost's own repository |
| `permissions` | Map of GitHub App permissions set to `"read"` or `"write"` |

Supported permission keys are listed below:

| Permission | Scope |
| :--- | :--- |
| `contents`, `pull_requests`, `issues` | Repository code, branches, pull requests, and issue threads |
| `actions`, `actions_variables`, `checks`, `statuses` | Workflows, Actions variables, check runs, and commit statuses |
| `deployments`, `metadata` | Deployments and repository metadata |

Before each run, the router mints one token per policy plus a read-only clone token for the outpost repo. The runner writes policy tokens atomically to `/data/github/<policy>`, sets `FACTORY_TOKEN_FILE` to the token file matching the run's repo, and refreshes tokens via `/tokens` every 30 minutes during long runs. Before each run starts, the runner gets new tokens and a new clone token from `/tokens`.

A policy can also get its tokens from one of the hub's [token providers](./secrets.md#token-providers). The runner writes those to `/data/tokens/<policy>` and refreshes them in the same way.

GitHub's runner setup configures a global `git` credential helper and a `/data/bin/gh` wrapper – when `gh` is installed – that read `FACTORY_TOKEN_FILE` on each invocation so refreshed tokens take effect immediately.

## Persistence across container sleep

When a container sleeps, everything on its local filesystem is discarded. The runner saves the worktree, the agent's session and `/tmp` to the hub's R2 bucket through `http://state.factory`. It saves every 60 seconds during a run, and again when the run ends, whether it succeeded or failed. A save with no changes uploads nothing.

Agents often use `/tmp` as a working area, so the runner saves it with the worktree, and restores it when a new instance checks out the worktree. It saves at most 512 MiB of `/tmp`. A bigger `/tmp` isn't saved, and the agent's next prompt in the conversation starts with a note that says so.

If a container fails during a run, the work up to the last save is kept. The next run in that worktree restores it and resumes the agent's session. See [Lost runs](#lost-runs).

```text [/data/]
/data/
├── home/                                # Shared $HOME for non-config startup files
├── agents/<agent>/                      # Isolated per-agent runtime config and transcripts
├── repos/<repo>.git                     # Bare repository clone, ephemeral
├── worktrees/<repo>/<branch>/           # Branch worktree checkout
├── scratch/<conversation>/              # Detached scratch checkout
├── sessions/<conversation>/<agent>.json # Saved session ID, cwd, and seen message hashes
├── github/                              # Refreshed policy token files, ephemeral
├── tokens/                              # Refreshed token files of the hub's token providers, ephemeral
└── bin/                                 # Token-reading CLI wrappers such as gh, ephemeral
```

::table{stack=false}

| Data | Persists across sleep |
| :--- | :--- |
| Branch and scratch worktree git bundles | Yes, committed on top of `HEAD` excluding gitignored files and `origin` commits |
| Agent session state files | Yes, stores session ID, worktree path, and seen message hashes |
| Runtime session transcript files | Yes, archived as a `.tar.gz` from the agent's transcript directory |
| Bare repository clones | No, re-cloned and fetched from `origin` on container wake |
| Gitignored untracked files | No, directories such as `node_modules` are excluded from the git bundle |
| Startup files, tokens, and wrappers | No, rewritten from `.factory/` and fresh router tokens on each run |

::

If you rely on dependencies such as `node_modules`, have the agent run install commands or check whether dependencies are present when resuming after a sleep.

### Which instance can use saved state

An instance can only use the saved state that its own runs need:

- The worktree and `/tmp` of its own branch or scratch worktree.
- The sessions of the agents that ran in it, in the conversations that they ran for. Someone resuming a session in the instance counts too.

Sessions are saved per conversation and agent, not per worktree. So if two triggers run the same agent in one conversation with different worktrees, both instances can use the agent's saved session in that conversation.

Conversations whose runs use the same branch share an instance, so they also share its worktree, `/tmp` and sessions. Return a different branch from [`worktree`](./triggers-and-worktrees.md#branch-worktrees-vs-scratch-worktrees) for work that must stay apart.

The instance of a [job's step](./jobs.md) can't use any of this state.

Next, see [Agents](./agents.md) to configure runtimes, prompts, and per-agent isolation.

# `@notation/factory`

Notation Factory's core package provides the outpost authoring classes, contract interfaces, resource definitions, and the portable router, deployer, and runner engines.

## Exports

| Import path | Purpose |
| :--- | :--- |
| `@notation/factory` | Hub resources, outpost classes, helpers, and TypeScript contracts |
| `factory-outpost` | Condition on `@notation/factory` exposing the outpost-safe subset for `.factory/infra.ts` |
| `@notation/factory/workflows` | Workflows for jobs, such as `reviewedPullRequest`. Outposts can import it |
| `@notation/factory/router` | Portable HTTP router, delivery helpers, signing helpers, and store contracts |
| `@notation/factory/deployer` | Outpost program compiler and evaluator helpers |
| `@notation/factory/runner` | Container PID 1 HTTP server entrypoint |

## Outpost classes

### `Container`

Declares a container environment inside `.factory/infra.ts` (`packages/factory/implementations/container.ts`):

```ts [.factory/infra.ts]
new Container(id, {
  image: "./Dockerfile",
  instanceType: "standard-1",
  runTimeout: "2h",
  idleTimeout: "2h",
  runtimes: [claude.runtime],
  policies: [code],
  files: { "~/.npmrc": "./npmrc" },
});
```

| Option | Details |
| :--- | :--- |
| `image` | Optional Dockerfile path relative to `.factory/`, defaults to provider default image |
| `instanceType` | Optional machine size: a size name for the hub provider, or `{ vcpu, memoryMib, diskMb }` |
| `runTimeout` | Optional time limit for each run, in seconds, minutes or hours, and at least 1 minute, defaults to `"2h"`. There is no maximum |
| `idleTimeout` | Optional limit on how long an agent, or a command of a job, may go without any output, and at least 1 minute, defaults to `"2h"` |
| `runtimes` | Optional `Runtime[]` array defaulting to `[]`, must not repeat runtime IDs |
| `policies` | Optional `PolicyContract[]` array defaulting to `[]` |
| `files` | Optional map of `~/...` targets to `.factory/` paths or JSON objects, defaults to `{}` |

### `Trigger`

Binds an event selector, container, agent, and worktree rule in `.factory/infra.ts`:

```ts [.factory/infra.ts]
new Trigger(id, {
  event: gh.issueComment({ mention: "@claude", from: github.collaborators() }),
  agent: coder,
  container: dev,
  worktree: (event) => `issue-${event.issue.number}`,
  base: "main",
});
```

| Option | Details |
| :--- | :--- |
| `event` | Required `Selector<E>` produced by a channel |
| `agent` | Required `Agent` whose runtime must appear in `container.runtimes` |
| `container` | Required `Container` that runs the agent |
| `worktree` | Optional callback returning a branch name string or `undefined` |
| `base` | Optional branch to cut new worktrees from, valid only with `worktree` |

### `Job`

Declare [an unattended job](../core/jobs.md) with `new Job(id, { event, container, secrets, issueRepos, pause, resume, run })`, or with `durable`, `timeout` and `stop` instead of `run`.

| Option | Details |
| --- | --- |
| `event` | GitHub issue selector with `labels` and `from`. Jobs default to `["opened", "labeled"]`. |
| `container` | Container for the steps that don't [name another one](../core/jobs.md#steps-choose-a-container-for-a-step). It needs at least one runtime, and the runtimes of the agents that use it. |
| `secrets` | Optional names of the outpost secrets that the job's steps can ask for. |
| `issueRepos` | Optional repositories, as `owner/name`, that the workflow can [create issues in](../core/jobs.md#steps-create-issues-in-another-repository). The hub must allow them too. |
| `pause`, `resume` | Optional selectors of the events that [pause and resume](../core/jobs.md#pause-and-resume-jobs) the job, from any channel. An issue selector for `resume` needs `actions`. |
| `run` | The `Workflow`, an async function that gets a `JobContext`. See [Steps](../core/jobs.md#steps). |
| `durable` | A workflow of `@notation/durable`, instead of `run`. See [Jobs on Durable](../core/durable-jobs.md). |
| `timeout` | Optional limit on how long the job may work, such as `"48h"`. It defaults to `"24h"`, and has no maximum. Only for jobs with `durable`. |
| `stop` | Optional selector of the events that [stop the job](../core/durable-jobs.md#stop-a-job). Only for jobs with `durable`. |

The options `workflow` and `requiredChecks` are deprecated. [Pass them to `reviewedPullRequest`](../core/jobs.md#move-from-workflow-to-run).

### `Policy` and `OutpostGroup`

`new Policy(id, { provider, scopes? })` declares a policy whose tokens the hub's `TokenProvider` named `provider` mints, with `scopes` defaulting to `[]`. See [Token providers](../core/secrets.md#token-providers).

Plugin authors extend `OutpostGroup` or `Outpost` to contribute entries to `OutpostConfig` without passing an outpost object explicitly.

## Hub resources and secrets

Exports marked hub-only below are omitted when `@notation/factory` resolves under the `factory-outpost` condition.

| Symbol | Role |
| :--- | :--- |
| `OutpostSecret` | Hub-only credential resource binding a secret as env var `name` for `allowedRepos`. Set `jobsOnly` to restrict it to job steps that ask for it |
| `TokenProvider` | Hub-only resource whose `module` mints the tokens of policies that name it, for `allowedRepos` |
| `RandomKey` | Hub-only credential resource generating `Bytes` random hex bytes, minimum `16`, rotatable |
| `RecordedKey` | Hub-only computed-output resource generating `Bytes` random hex bytes, minimum `16`, stored in state |
| `RouterSync` | Hub-only resource calling `POST /sync` with `x-factory-sync` after deploy |
| `reposOverlap(a, b)` | Hub-only helper returning `true` when two `RepoPattern[]` allowlists share any repository |
| `bindingName(id)` | Normalizes `id` into an uppercase env or binding identifier |
| `scopedName(name, max)` | Computes a Notation physical name capped at `max` characters |
| `single(items, ctx)` | Unwraps a single contribution or throws `ContributionConflictError` |
| `Service` | Contract of a hub service: `{ readonly name: string }` |
| `isServiceName(name)` | Hub-only check that `name` is a lowercase DNS label other than `state` and `runner` |

## `@notation/factory/router`

| Symbol | Role |
| :--- | :--- |
| `handle(request, store)` | Portable HTTP request handler for webhooks, syncs, relays, and admin routes |
| `advance(record, store, now?)` | Advances pending dispatches in a saved delivery record |
| `watch(record, watches, store, now?)` | Restarts runs whose container stopped, up to 3 times in a row, and marks runs lost after 5 minutes without a heartbeat, and posts their notices |
| `redeployRepo(change, store)` | Redeploys a repository outpost config after source changes |
| `outpostKey(repo)` | Returns the lowercase store key for a repository outpost |
| `RESTART_PATH`, `RESTART_CALLBACK_PATH` | Router paths for the restart link and its sign-in callback |
| `webhookPath(key)` | Returns the webhook URL path for a connection key |
| `allowsRepo(allow, repo)` | Checks whether a repository matches a `RepoPattern[]` allowlist |
| `failedDelivery` | Formats a settled failed `DeliveryRecord` into a `FailedDelivery` |
| `replayRecord` | Resets failed and lost dispatches for replay |
| `heartbeatWatch` | Returns what to store for a heartbeat: its time and message, whether its container stopped, or `{ done: true }` |
| `lostAt` | Returns when the router marks a watched run lost |
| `settled` | Returns `true` when no dispatch is pending |
| `nextTry(record, now)` | Returns when to retry the record's pending dispatches, if it has any |
| `mergeRecord(read, changed, stored)` | Combines an alarm's changes with a restart or replay saved in the meantime |
| `KEEP_DELIVERY_MS` | Retention duration for settled deliveries in milliseconds, 7 days |
| `LOST_AFTER_MS` | Time without a heartbeat before a run is lost, 5 minutes |
| `deriveKey` | Derives a purpose-scoped HMAC key from the router root key |
| `hmacHex` | Computes a lowercase hex HMAC-SHA256 digest |
| `timingSafeEqual` | Constant-time string equality check for signatures |
| `signBuildReport` | Signs a `BuildReport` payload for the `/builds` route |
| `signSync` | Signs a `POST /sync` header value with timestamp and origin |
| `SYNC_HEADER` | Header name `x-factory-sync` carrying signed sync credentials |
| `SERVICE_HEADERS` | The headers that name a service request's sender: `x-factory-repo`, `x-factory-container` and `x-factory-conversation` |
| `readServiceEvent(request, key)` | Returns the `ServiceEvent` that the router signed, or `undefined` for any other request |
| `RouterStore` | Storage and binding interface required by the router |
| `Inbox` | Delivery persistence, retries and heartbeats interface |
| `DeployLog` | Persistence interface for latest repository deploy results |
| `RemoteDeployer` | Deployer RPC contract called by the router |
| `ChannelModule` | Interface implemented by channel webhook modules |
| `RemoteChannel` | Channel worker RPC contract bound to the router |

## `@notation/factory/deployer`

| Symbol | Role |
| :--- | :--- |
| `deploy(repo, sourceFiles, context)` | Evaluates `.factory/` files and stores the repository outpost config |
| `evaluateOutpost(repo, files, context)` | Compiles and evaluates `.factory/infra.ts` into an `OutpostConfig` |
| `worktree(repo, trigger, payload, context)` | Evaluates a trigger's `worktree` callback against its deployed config |
| `jobSnapshot(repo, context)` | Returns the program of the repository's workflows, and the outpost config that belongs to it |
| `replayJob(program, input, context)` | Runs a job's workflow until it waits for a step that hasn't ended |
| `outpostProgram(files)` | Builds the isolate `Program` that collects an outpost configuration |
| `worktreeProgram(files, trigger, payload)` | Builds the isolate `Program` that computes a trigger branch name |
| `Program` | ES module bundle type executed by `DeployerContext.evaluate` |
| `DeployerContext` | Platform adapter interface for isolated evaluation and outpost storage |

## `@notation/factory/runner`

Runs the container HTTP server exposing `POST /runs`, returning `202`, and `GET /status`, returning `{ active }`. Honors optional environment variables:

::table{stack=false}

| Environment variable | Default |
| :--- | :--- |
| `FACTORY_RUNNER_PORT` | `8080` |
| `FACTORY_DATA` | `"/data"` |
| `FACTORY_STATE_URL` | `"http://state.factory"` |
| `FACTORY_MODULES_URL` | `"http://runner.factory"` |
| `FACTORY_TOKEN_REFRESH_MS` | `1800000` |
| `FACTORY_PROGRESS_INTERVAL_MS` | `10000` |
| `FACTORY_CLOCK_INTERVAL_MS` | `60000` |

::

Millisecond intervals default to 30 minutes for token refresh, 10 seconds for progress updates, and 60 seconds for clock updates.

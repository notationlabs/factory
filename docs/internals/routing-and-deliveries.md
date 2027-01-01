# Routing & Deliveries

Notation Factory routes HTTP traffic through `handle` in `packages/factory/router/handle.ts` and persists runnable webhooks inside Cloudflare's `DeliveryInbox` Durable Object before returning 202. A delivery survives router restarts and image build delays without minting tokens early or dropping events.

```mermaid [DeliveryInbox state machine]
stateDiagram-v2
  [*] --> Pending: DeliveryInbox.receive()
  Pending --> Dispatched: Worker accepts run
  Pending --> WaitingBuild: Worker returns 503 building
  WaitingBuild --> WaitingBuild: 30s alarm poll (up to 3h)
  WaitingBuild --> Failed: Build failure / cancel / timeout
  WaitingBuild --> Dispatched: Image live & run queued
  Pending --> Failed: Dispatch throws
  Failed --> Pending: factory infra replay
  Dispatched --> Pending: Container stopped (up to 3 times in a row)
  Dispatched --> Lost: No heartbeat for 5 min, or container stopped again
  Lost --> Pending: Restart link or factory infra replay
  Dispatched --> [*]
  Failed --> [*]: Deleted after 7d
  Lost --> [*]: Deleted after 7d
```

## Router endpoints

`handle` dispatches requests across webhook ingestion, container callbacks, build reporting, sync, and operator administration:

| Route | Caller and action |
| :--- | :--- |
| `POST /webhook/<key>` | Verifies delivery via channel Worker and enqueues runs or redeploys |
| `POST /relay` | Verifies `ReplyTicket` and optional message signature, then posts or edits the reply. With `silent`, posts nothing and deletes the run's message instead. Refuses replies from lost runs with 409. A final reply with a `report`, for a ticket that names a session, gets the reply footer, which shows the ticket's container and instance. Its runtime session ID goes in the session's record only if the record still has that container and instance. The channel keeps the footer whole when it shortens a long reply |
| `POST /messages` | Verifies `ReplyTicket` and fetches ordered thread messages |
| `POST /heartbeat` | Verifies `ReplyTicket` and records the run's heartbeat |
| `POST /tokens` | Verifies `TokenTicket` and refreshes container policy tokens, and the clone token if the request sets `clone` |
| `POST /builds` | Verifies `BuildReport`, logs latest build, updates commit check |
| `POST /sync` | Syncs connection webhooks and queues allowed repositories |
| `GET /restart` | Checks a restart link and redirects to sign-in |
| `GET /restart/callback` | Signs the person in, checks them against `from`, and restarts the run |
| `GET /restart/started` | Confirms the restart, when the delivery has no URL to return to |
| `POST /admin/sign-in` | Starts GitHub OAuth sign-in for the `factory` CLI |
| `POST /admin/session` | Exchanges an OAuth code for a 4-hour session token, for anyone who signs in |
| `GET /admin/repos` | Lists the last deploy and container builds of each repository where a role grants `deploys:read` |
| `GET /admin/deliveries` | Lists the failed deliveries retained in the inbox, of the repositories where a role grants `deliveries:read` |
| `POST /admin/replay` | Re-queues failed deliveries with fresh run IDs, of the repositories where a role grants `deliveries:replay` |
| `POST /admin/jobs/pause`, `POST /admin/jobs/resume` | Pauses and resumes the jobs of an issue or a repository, where a role grants `jobs:pause` |
| `GET /admin/serves` | Answers whether the hub has an outpost for a repository. It answers no unless a role lets the signed-in person use `containers:ssh`, `sessions:resume` or `jobs:pause` on the repository |
| `GET /admin/instances`, `POST /admin/shell`, `POST /admin/release` | Lists container instances, and opens and ends shells in them, where a role grants `containers:ssh`. See [Container Access](./container-access.md) |
| `GET /admin/sessions`, `GET /admin/sessions/<id>`, `POST /admin/sessions/<id>/resume`, `POST /admin/sessions/<id>/release` | Lists, resolves, resumes and releases sessions, where a role grants `sessions:resume`. A session that the person may not resume answers 404, as an unknown one does |
| `GET /s/<id>` | A page that says how to resume the session. It doesn't look the session up |

## Webhook ingestion and deduplication

When a webhook hits `/webhook/<key>`, the router delegates signature checks and parsing to the connection's channel Worker:

- **Rejected or ignored** – Invalid signatures return 401; unhandled events or self-replies from the connection's App return 200 and start nothing.
- **Source changes** – Pushes to the default branch and App installation changes deploy the repos that the code host's `allow` list includes. On Cloudflare, each repo has a `RepoSync` object, which deploys it and tries a deploy that fails up to 8 times over about an hour.
- **Accepted events** – Only triggers matching the channel, event, and scope whose author check returns `"allowed"` become pending dispatches.

Before responding 202, the router calls `store.inbox.receive(record)`. Because `DeliveryInbox` uses `idFromName("<connection>/<id>")` and checks whether a record exists, duplicate platform deliveries return 200 without creating duplicate runs.

## Job queue

This section describes jobs with `run`. For jobs with `durable`, see [Jobs on Durable](#jobs-on-durable).

A [job](../core/jobs.md) is a workflow that the outpost's config defines. The hub doesn't know the process. It knows how to replay the workflow and how to perform each kind of step.

For a matching job, the router asks the deployer for a snapshot. The snapshot has a program with the repository's `.factory/` code and the SDK, and the outpost config that the same files evaluate to. The router saves the issue, the agents' settings, the file mappings and time limits of the outpost's containers, and the program in the repository's `JobQueue` Durable Object before answering the webhook. Jobs with the same program share its record, and the last one deletes it.

The queue records each delivery ID, including deliveries it ignores while the issue is active. It accepts a fresh label event for the same issue and job after the job ended, unless it merged a pull request.

### Pauses

The queue keeps each pause under its own key, and not on the jobs, so a pause also covers jobs that are queued later:

| Key | Set by |
| :--- | :--- |
| `paused/repo/*` | `factory jobs pause` |
| `paused/repo/<job>` | An event without an issue |
| `paused/issue/<number>/*` | `factory jobs pause --issue` |
| `paused/issue/<number>/<job>` | An event on the issue. An issue that is opened with the pause label counts as such an event |

GitHub can deliver events in any order. The queue ignores a pause or resume event that is older than the last one for the same key, or than the last `factory jobs resume` for the issue. If a pause and a resume have the same time, the pause wins.

The event of another label can also arrive before the one of the pause label. So for a label that is added in the first ten seconds of an issue that has the pause label, the router asks GitHub who added the pause label and when, and checks that person against `from`. The time of that pause is when its label was added, so another label can't repeat a pause that a person has ended.

A job is paused while any of its four keys exists. Only the alarm writes the jobs, so the queue also keeps a record of each queued job's pauses, at `job-pauses/<number>`. It writes this record in the same transaction as the keys, with the times when a pause began and ended. The next alarm applies the record to the job, so a crash or a quick resume can't lose a pause.

When the alarm applies a pause:

- A job that hasn't started any work loses its steps and attempts, which releases its locks. It keeps its place in line for each lock. When it's resumed, the deployer makes a new snapshot of the config for it.
- Any other job keeps its steps. A run that no runner has claimed gets a new attempt ID, without using up a retry.

The queue refuses a runner's claim while the job is paused or a pause isn't applied yet, and for an attempt ID that the job no longer has. So a runner that waited for a container never starts its agent during a pause.

The alarm checks for a pause again just before each step, and before it hands a run to the container. A step that has passed this check finishes. For a paused job, the alarm only saves what runners report. If no job has anything else to do, the queue sets no alarm.

On resume, each open step gets the paused time added to its time limit.

### Replay

```mermaid [A job's checkpoints]
sequenceDiagram
  participant Q as JobQueue alarm
  participant I as Isolate
  participant R as Runner or GitHub
  Q->>I: results of the finished steps
  I-->>Q: all steps that the workflow asked for
  Note over Q: save the new steps and their attempt IDs
  Q->>R: perform the open steps
  R-->>Q: outcome
  Note over Q: save the outcome
  Q->>I: results, with the new one
```

`advanceJob` in `packages/factory/router/jobs.ts` does one of two things in each call, and the alarm saves the job after it:

1. If steps have finished since the last replay, it runs the program in an isolate with no network access. `packages/factory/deployer/replay.ts` runs the workflow from its start and gives it the finished steps' results one at a time, in their original order. It returns every step that the workflow asked for. The hub compares them with the saved steps, and adds the new ones. The job stops if a saved step is different.
2. Otherwise, it performs the open steps, and saves the outcome of those that finish.

A step's value in the workflow has the step's number. Later steps refer to a value by that number, so the hub uses its own record of a commit, a change or a verdict, and never what the workflow passes back. The files of a change stay in the hub until they're published.

A step refers to its container by ID, or runs in the job's container. The hub sends the run to the outpost Worker of that container, with the settings that the job was queued with. The container has to be in the outpost's current config too, and an agent's runtime has to be in the container's current `runtimes`.

A job's program doesn't change while it runs, but the hub can. The messages in `packages/factory/lib/job-protocol.ts` must stay compatible with the programs of running jobs.

### Jobs from version 0.14

Version 0.14 saved how far a job was in a process that the hub knew, and not a workflow. When the alarm reads such a job, `upgradeJob` in `packages/factory/router/saved-jobs.ts` turns it into a job that runs `reviewedPullRequest` with the same nodes.

The workflow starts from its beginning, and the hub answers its first steps from the old record, such as the pull request that the job opened and the reviews that it got. A run that is still working at the upgrade belongs to the step that asks for the same work. The job continues with new steps where the old record ends.

Cloudflare doesn't replace all of the hub's code at the same moment. For some minutes, the new router can call a `JobQueue` object that still runs version 0.14, or the reverse. So the router gives the queue the program in the job's own record, together with the nodes of a job that is declared with them, and the alarm can read each of these records. The outpost's config also keeps the nodes, because the old queue reads them.

### Attempts

An agent or command step has an attempt ID, which the queue saves before dispatch. The runner claims the ID through `/heartbeat` before starting. The queue accepts a single claim. Heartbeats and final reports go into separate records so that an alarm waiting for a remote call cannot overwrite them. Job replies to `/relay` update the queue without posting progress to the issue. A lost attempt gets a new ID, up to three times.

The deployer posts these runs to the outpost Worker's `/jobs` path. A Worker from before version 0.15 doesn't have it, so the hub waits for up to three hours until the deploy after its own upgrade has replaced the Worker. The result of an earlier build doesn't end the wait, since the old Worker worked in spite of it. This also applies to a failed deploy that is older than the run, so each queued job can wait for three hours until the outpost is deployed again.

### Account usage limits

The deployer supplies an account per runtime ID. The repository queues share a `JobQueue` object named `usage` that stores the latest retry time for each runtime. They check it before dispatch and again at claim, since a container can wait for capacity. The queue takes the runtime from the saved agent settings.

When a runner reports an exhausted limit, the queue saves the report and shares the reset time. The queue accepts reset times up to seven days and an hour after the report arrived. This allows an hour of clock skew for a weekly limit. For a missing, past or later time, it waits 30 minutes from the report instead. The alarm repeats the shared write before advancing jobs in case the hub stopped between writes.

The step gets a new attempt ID and keeps its retry count. The queue saves that ID and the previous run to restore before dispatch. A person can pause the job independently. The issue's wait comment has a marker per job and runtime, so the hub can update the time or recover from a lost response.

### Alarm and locks

The alarm advances up to 20 jobs that are due, in the order of the queue. It makes their remote calls at the same time, then saves each job in its own transaction. Each job saves when it's due next, and the alarm is set for the earliest. An error delays only its own step.

Before that, `grantLocks` gives free locks to the jobs that wait. A job has a lock from the end of its `lock` step until it asks for the matching `unlock` step or ends. The lock isn't stored anywhere else, so a crash can't leave a lock without an owner.

### GitHub writes

Before publishing a change, the queue has saved the files, parent commits, branch name and commit date. It splits large records across storage keys and saves the parts in the same transaction. The hub can recreate the same commit and find an existing pull request after an interrupted API call. The GitHub channel checks the branch before merging and uses a non-forced update to the exact approved commit. Hidden markers identify each comment. After a lost response the hub checks for an existing comment from its App before posting again.

An issue in another repository also starts with a marker. Before the hub creates it, it lists the issues that the App's bot account created there since the step began, and uses the one with the marker. Another account can copy a marker, so its issues don't count. The GitHub channel mints the token for this, and it can only write that repository's issues. `packages/github/router/untrusted.ts` makes the agent's text safe to post.

## Jobs on Durable

A job with [`durable`](../core/durable-jobs.md) doesn't use the `JobQueue`. `packages/cloudflare/workers/durable-jobs.ts` has its classes:

| Class | Role |
| :--- | :--- |
| `JobHub` | A Durable Object for each repository. It has the hub's records of the jobs, their pauses and their locks, and performs their steps |
| `JobInstance` | A Durable Object for each job. It runs the repository's workflow with Durable, and the hub deletes it when the job ends |

```mermaid [A step of a job]
sequenceDiagram
  participant W as Workflow in an isolate
  participant I as JobInstance
  participant H as JobHub
  participant R as Runner or GitHub
  W->>I: asks for a step
  I->>H: request with the step's parameters
  Note over H: check the parameters against the job's record
  H->>R: perform the step
  R-->>H: outcome
  H->>I: answer
  I->>W: the step's result
```

The repository's code can change everything in the `JobInstance`, so the hub doesn't trust what comes from there. A step refers to a commit, a change or an approval by its ID, and the hub looks up the ID in its own record of that job.

The times until which accounts are out of usage stay in the `JobQueue` object `usage`, so the jobs of both engines wait for the same account.

Calls between the two objects are safe to repeat, and are made again if either of them restarts.

## Alarm loop and build waiting

`DeliveryInbox` immediately arms an alarm to run `advance(record, store)`. On its first pass, `advance` executes five steps:

1. Acknowledges the triggering post once through the channel Worker.
2. Re-reads the current outpost configuration and resolves `deployer.worktree`.
3. Gives the agent's session in the conversation its session ID, or keeps the one it has, and records the run's container and instance and the time. The `ReplyTicket` names the session, the container and the instance.
4. Mints a fresh `cloneToken` and per-policy installation tokens.
5. Invokes `deployer.run(run)` to queue execution on the outpost container.

A session ID is 6 characters, taken from a SHA-256 hash of the repo, the conversation and the agent. Two dispatches for the same session get the same ID without a lock. If another session already holds the ID, the router hashes again with an attempt number. `store.sessions.get(id)` returns the session's record. If the store fails, the run starts without a session ID, and its reply gets no footer. On Cloudflare, KV keeps a session's record for 30 days after a dispatch last wrote it, and lists a repo's sessions from keys under `session-repos/<repo>/`.

If an outpost container is still on its initial build, its placeholder Worker returns HTTP 503. On the first wait, `waitForBuild` posts a booting notice to the thread and schedules the next alarm 30 seconds later (`BUILD_POLL_MS`). Subsequent alarms skip token minting while `OutpostDeployment` reports a queued or active build.

`advance` and `watch` wait on the deployer and the channels, and a restart or replay can save the record during that wait. So the alarm saves the result of `mergeRecord`. The alarm only changes pending and dispatched dispatches, and a restart or replay only changes failed and lost ones, so the two never change the same dispatch.

The alarm must not block other calls while it waits on the deployer, because the outpost Worker posts the run's first heartbeat to this inbox before that call returns.

Any failure after resolving the conversation posts an error notice instructing operators to run `factory infra replay`. Once every dispatch settles, failed deliveries remain indexed in KV for 7 days (`KEEP_DELIVERY_MS`) before Durable Object cleanup. Operators can re-queue failed dispatches with fresh run IDs through `/admin/replay`.

## Heartbeats and lost runs

Factory sends a heartbeat for each run to `POST /heartbeat` every minute:

1. The outpost Worker sends the first heartbeat when it takes the run. It keeps sending them while it starts the container.
2. Once the runner has the run, the runner sends them, whether the run is queued or running.

The router starts watching a run at its first heartbeat. An outpost Worker built before heartbeats existed sends none, so its runs are never marked lost.

A reply posted with `done` ends the watch. So does a `silent` reply, once the router has deleted the run's message. The router records `done` only after the channel has posted the reply, so a failed final reply leaves the run watched. If the channel fails to post a reply, the router answers 502 with the channel's error, and the runner tries again. Heartbeats that arrive after `done` are ignored.

Once a heartbeat has started the watch, a reply without `done` counts as a heartbeat too. The router records the ID of the message that the reply posted, so the lost notice replaces that message even if the run stops before its next heartbeat. A heartbeat that names no message keeps the recorded ID.

A heartbeat with `stopped` says that the run's container stopped, and that the runner saved the run's worktree and session first. The inbox alarm runs `watch` at once after it (`lostAt`). Unless the router has already restarted the dispatch's run this way `MAX_RESUMES` (3) times, `watch` restarts the run itself:

1. Replaces the run's message with "The container is restarting. This run will resume shortly."
2. Gives the dispatch a new run ID, marks it `restarted`, and counts the restart in `resumed`.
3. Sets the dispatch to `pending`, due in 30 seconds (`RESUME_DELAY_MS`), so the old container has exited when the router dispatches the new run.

The new run starts a new container, which resumes the saved worktree and session, and its first reply replaces the notice. A restart from a link or from `factory infra replay` resets `resumed`.

The inbox alarm also runs `watch` within 5 minutes (`LOST_AFTER_MS`) of each heartbeat. For each run with no heartbeat in the last 5 minutes, or with a `stopped` heartbeat once the router has restarted it 3 times, `watch`:

1. Marks the dispatch `lost`.
2. Replaces the run's message with a notice that has a restart link.
3. Lists the delivery as failed again, and keeps it for 7 more days.

A restart, from the link or from `factory infra replay`, gives the dispatch a new run ID and marks it `restarted`, which the router passes to the new run. The router treats the old ID as lost too (`isLost`). If the old run's runner comes back, the router answers its heartbeats with `lost` and its replies with 409, so it can't overwrite the notice. The runner then stops the old run.

## Restart links

A restart link is `<router>/restart?run=<token>`. The token is a signed ticket that names one run. It expires after 7 days (`KEEP_DELIVERY_MS`). See [Security & Tickets](./security-and-tickets.md#restart-links) for how it is signed.

1. `GET /restart` checks the token and that the run is still lost, then redirects to the channel's sign-in.
2. `GET /restart/callback` checks the token again and signs the person in.
3. The channel's `canTrigger` checks the person against the trigger's `from` in the current outpost config. GitHub uses the person's role on the repo. `team` entries don't match yet.
4. The router replaces the lost notice with "Restarting...". The new run's first reply replaces that notice.
5. The inbox's `restart` sets that dispatch back to `pending` with a new run ID.
6. The router redirects to the issue or comment that started the run. If the delivery has no URL, it redirects to `GET /restart/started`. The redirect means a reload doesn't reuse the sign-in code.

The channel handles sign-in because the router doesn't know which platform a delivery came from.

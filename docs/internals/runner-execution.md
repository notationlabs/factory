# Runner Execution & Prompts

The following sections describe trigger runs. The agents and commands of a [job](../core/jobs.md) run in dedicated instances. Each step starts with a fresh checkout of the requested commit. It reads the prompt and startup files from a separate base checkout. It sends the agent's verdict, or the command's exit code and output, to the [job queue](./routing-and-deliveries.md#job-queue). Only an agent of an `edit` step also sends the files that it committed. A command's process gets the secrets that its step names, and no account of a runtime.

When a job agent finishes, the runner saves its session metadata and any available transcript in the hub's R2 bucket under `outposts/<state instance ID>/jobs/<run ID>/`. The files are `session.json` and `session.tar.gz`. Use the run ID from the logs or the issue's blocked verdict to find the files.

- When an agent reaches a [usage limit](../core/jobs.md#when-an-account-runs-out-of-usage), the runner saves `checkout.bundle` before reporting the limit. The bundle includes local commits and a snapshot of tracked files and untracked files that Git doesn't ignore. The next attempt restores the checkout at the same path, with uncommitted files unstaged. If the runner can't restore the checkout, it logs the reason and starts the step again from the requested commit with a new session. If only the transcript fails to restore, the runner logs the reason and starts a new session with the restored checkout.
- When an `edit` agent fails to hand off changes for another reason, the runner saves local commits in `commits.bundle`. It excludes uncommitted files.

Only the instance for that attempt can write its files. The outpost Worker takes the previous run ID from the hub's signed dispatch. It lets the new instance read only that attempt's `checkout.bundle` and `session.tar.gz`. Treat both as sensitive. They may contain credentials or tool output.

Notation Factory runs the container HTTP server (`packages/factory/runner/index.ts`) as PID 1 on port 8080. Rather than baking runner or plugin versions into repository Dockerfiles, the container entrypoint downloads `runner.ts` at boot from `http://runner.factory/runner.ts` and dynamically imports runtime and code-host modules per version.

## Request intake and locking

The outpost Worker wakes the container via `startAndWaitForPorts` (passing account and allowed outpost secrets as container env vars) and posts signed `Run` payloads to `POST /runs`. The runner queues runs immediately with 202 and serializes work using two async mutex chains:

| Lock key | Serialization scope |
| :--- | :--- |
| `repo` | Serializes `git fetch --prune` into the bare repository clone via `fetchRepo` |
| `branch:<repo>:<branch>` | Serializes agent execution per repository branch worktree via `execute` |
| `scratch:<conv>` | Serializes agent execution per conversation scratch worktree via `execute` |

The runner also takes `POST /attach` and `POST /release`, which start and end a connection's lease, and `GET /status`, which counts the runs it holds and its leases. A resumed session's lease takes its worktree's turn in the worktree lock. See [Container Access](./container-access.md).

Each run fetches `code-host.ts` and `runtimes/<id>.ts` from `FACTORY_MODULES_URL` and caches them by content hash under `/data/modules/` so updated hub modules load without restarting the container.

`codeHost.setup` runs once per module version to configure git credentials and install a `gh` wrapper in `/data/bin` that reads `FACTORY_TOKEN_FILE` per invocation.

## Token refresh and environment

A run may wait in the queue for longer than its tokens last, since the router mints them when it dispatches the run. So before the runner updates the repo's clone, it posts `TokenTicket` to `/tokens` with `clone: true`, and the router answers with new policy tokens and a new clone token. If that request fails, the runner logs the error and the run goes on with the tokens it was dispatched with. A router that predates `clone` answers with the policy tokens alone, and the run keeps its clone token.

Before launching the agent CLI, `writeTokens` atomically writes each code host policy's token to `/data/github/<policy>`, and each token provider's to `/data/tokens/<policy>`, with mode 0600 using a temporary file and rename.

While the agent runs, up to the container's `runTimeout`, a 30-minute timer posts `TokenTicket` requests to `/tokens` and rotates those token files before GitHub's 1-hour expiry.

## Commit trailers

The runner writes a `git` wrapper to `/data/bin`, which is first on the agent's `PATH`, when the agent has a `commitTrailer` or its runtime's runner module does. The wrapper changes only `git commit`. It adds the agent's trailer with `--trailer`, and removes the runtime's own trailer from the command's arguments. It reads them from `FACTORY_COMMIT_TRAILER` and `FACTORY_REMOVED_TRAILER`. The runner's own git commands don't use the wrapper.

If the container's git is older than 2.32, which has no `--trailer`, the run goes on without the agent's trailer and its reply says so.

## Account credentials

When a runtime declares `credential`, the runner asks the Cloudflare deployer for a lease through `POST http://runner.factory/credential`. The deployer uses an `AccountCredential` Durable Object per account secret name. It compares the digest of the container’s secret with the current vault value on each request. Replacing the secret invalidates the old lease and starts a new login on the next acquisition.

If the account is busy or the hub is temporarily unavailable, a headless run posts a progress message and retries for up to two hours. An interactive request returns HTTP 409 immediately for a busy account and makes up to three attempts for a temporary failure. The runner stops immediately on HTTP 403 or 410.

The runner reuses the lease ID on each attempt so it can recover a grant whose response was lost. If it gives up without knowing whether the hub granted the lease, it asks the hub to release that ID.

The runner writes the login under the agent’s config directory with mode `0600`. It renews the lease every 20 seconds and sends any refreshed login. If the CLI is still writing the file, the runner renews without sending it and checks again on the next renewal. The hub stores the login separately from worktree and session archives.

HTTP 403 or 410 stops the CLI immediately. For temporary failures the runner retries while another request can finish within 75 seconds of the last successful lease request. After 90 seconds, another container can take over. Until that happens, the hub still accepts a refresh from the previous owner.

On exit the runner tries up to three times to release the account. If the hub stays unavailable, the runner posts the agent’s answer with a warning and keeps any unsaved refresh in the agent’s config directory. Before the next run there, the runner retries the upload under the original lease. If another container has taken over, the hub rejects that upload. Losing the instance before a refresh reaches the hub can require a [new login](../reference/codex.md#login-refresh-and-replacement).

## Prompt construction and injection defense

When a run leaves the queue, `readThread` fetches the full thread live from `POST /messages`. If the router can't be reached or answers with a 5xx status, the runner waits 5 seconds and asks again, up to 3 times in all. The router's own requests to GitHub are retried as well, so a brief failure between Cloudflare and GitHub doesn't fail the run.

`readThread` then compares SHA-256 `bodyHash` digests against the conversation's saved `seen` map:

- **Deduplication** – New sessions receive the whole thread; resumed sessions in the same `cwd` receive only unseen or edited messages, skipping the run silently if nothing changed, no `conversation.event` fired and the run isn't `restarted`.
- **Restarts** – A run with `restarted` replaces a lost run. Its prompt starts with a note that the last run's reply didn't reach the thread, and it never skips.
- **New sessions** – A run whose conversation has `newSession` starts a new session with the whole thread, and a note about the `/new` command. The session file keeps the ID of the message that asked for it as `startedBy`, so a restart of that run resumes the new session instead of starting another.
- **Compaction** – A run whose conversation has `compact` sends the agent no prompt. The runner runs the CLI with the runtime's `compact` call in place of `args` and `input`, and replies with the sizes from the `compaction` that the call's `parse` returns. Only the message with the command is added to `seen`, so the next run gets the other unread messages. If the runtime has no `compact`, or the agent has no session in the worktree, the run ends with a reply that says so.
- **Trust attributes** – Rendered `<message>` tags carry sender identity, role, and `can_trigger_agent` attributes for human posts or `agent` for hub replies, escaping embedded message tags in bodies.
- **System prompt** – `systemPrompt` combines the runner's headless instructions, channel context such as repository and role definitions, and the agent's optional `.factory/` prompt file.

## Streaming progress and shutdown

While streaming CLI output, `replies` throttles `POST /relay` edits to every 10 seconds (`PROGRESS_INTERVAL_MS`) and updates the elapsed clock every 60 seconds (`CLOCK_INTERVAL_MS`).

Each update passes the router-signed `ReplyMessage` ID so progress overwrites the same comment throughout the run.

The final relay carries a `report`: the runtime's name, the runtime's session ID, the model and effort that the CLI reported, the worktree's `HEAD` commit, the run's duration, and the `stats` that the runtime's `parse` returned. The router records the session ID and builds the reply footer from the report. A skipped run's note carries no report.

If the final relay fails with a network error or a 5xx status, the runner tries it again after 10 seconds, doubling the wait each time, up to 5 times in total (`FINISH_ATTEMPTS`). If it still fails, or the router refuses it because the run is lost, the runner saves the session again with the `seen` hashes from before the run. The next run then gets the run's messages again.

If the agent's final message is `[no reply]`, the runner sends its last relay with `silent` and `done`, and the router deletes the progress comment. Case, markdown and punctuation around the marker don't count, so `**[No reply].**` is the marker too. The runner never shows the marker as progress. A run that has notes, such as a failed save, posts its notes as the reply instead.

## Heartbeats

The runner posts a heartbeat for each run it holds. It posts one when it takes the run and then one every 60 seconds (`HEARTBEAT_INTERVAL_MS`). The run's final reply carries `done`. A run that ends without a reply, such as a skipped run, sends a `done` heartbeat instead. If that heartbeat fails with a network error or a 5xx status, the runner tries again after 10 seconds, up to 3 times in total.

If the router answers a heartbeat with `lost`, or refuses a reply with 409, the runner ends the run. A queued run doesn't start. For a running run, the runner stops the agent and saves the worktree and session. It posts nothing more for that run.

## Stopping the agent

The runner starts each command in its own process group. To stop the agent, it sends `SIGTERM` to the group, and `SIGKILL` 10 seconds later. This also stops the processes that the agent started, such as `tsc` or a dev server. The runner stops the agent when the run is lost, when it has run for the container's `runTimeout`, when it has had no output for the container's `idleTimeout`, or 30 seconds after the CLI has finished its work (`RESULT_GRACE_MS`). A CLI has finished once it writes a result, unless its runtime has [`finished`](../authoring/runtimes.md#implementing-runtimerunner). Claude Code's runtime does, because Claude Code can write a result and then wait for a background command. When it stops the agent at that limit, the run's error says that the run hit the time limit, not the CLI's exit code. The runner waits for the CLI's output to close, which a process that the agent started, such as a dev server, can keep open. After the `SIGKILL` it no longer waits.

The final result is the reply if it isn't an error, whatever the CLI's exit code. If a conversation's CLI fails or reaches the time limit while `finished` shows that it was still working, the run fails and its error quotes the last result. A job's run fails whenever its CLI fails or reaches the limit.

When Claude Code's last turn has no text, a conversation's reply is the last message before it. The runner asks a job's agent for its verdict again instead, because the background work can change the verdict.

If the CLI writes no result, or an error result, the run fails. The error gives the CLI's exit code, or the signal that stopped it, such as `SIGTERM (exit code 143)`. In a conversation it then quotes the error result, or else the end of the CLI's stderr. In a job it gives a short description of errors it recognizes, such as a failed login, because the issue can be public. It never quotes stdout, which is the CLI's event stream.

## Container logs

The runner writes one JSON object per line to stdout, which is the container's log. It logs when each run starts, finishes, fails or is skipped.

It also logs each tool call the agent makes, using the runtime's `tools` function. The line has the run ID, the worktree's branch, the tool name and the tool's main argument:

```json
{"at":"2026-11-26T10:04:12.551Z","run":"5f0c…","worktree":"<branch>","tool":"Bash","argument":"pnpm typecheck"}
```

The main argument is the first string field among `command`, `file_path`, `path`, `pattern`, `url` and similar names. If there is none, it is the whole input as JSON. The runner cuts it to 200 characters.

## earlyoom

At startup, the runner runs `earlyoom -r 60 -s 100,100` and logs its output. `-s 100,100` makes earlyoom ignore swap. If earlyoom isn't installed, the runner logs `earlyoom missing` and carries on.

Only root can lower an OOM score. The container's entrypoint starts as root, sets its `oom_score_adj` to -900, and becomes `factory` before it runs the runner in the same process. The processes the runner starts, such as earlyoom and git, inherit -900.

The runner starts the agent's CLI through `sh`, which raises `oom_score_adj` to 0 and then runs the CLI. Every process the agent starts inherits 0. So do the processes that other users start, such as Docker's containers. earlyoom then kills whichever of them uses the most memory.

If the kernel refuses -900, the runner keeps 0, and `sh` raises the agent's CLI to 500 instead, so that earlyoom kills the agent's processes before the runner. The runner logs both scores when it starts listening. Debian 12 ships earlyoom 1.7, which has no `--ignore` option, so the runner relies on the score alone.

When earlyoom kills a process, the runner adds a note to the reply of the active run. Each container serves one worktree and runs one run at a time, so the note always belongs to that run.

## Container shutdown

Linux ignores unhandled signals sent to PID 1, so the runner handles `SIGTERM` itself. When Cloudflare stops the container, the runner ends each run it holds as it ends a lost run: it stops the agent, saves the worktree and session, and posts nothing. It also ends each connection's lease, which saves each resumed session. It waits up to 2 minutes for these saves (`STOP_SAVE_TIMEOUT_MS`). Once the runs' saves are done, it posts a heartbeat with `stopped` for each run, with a 5-second timeout. Cloudflare documents no time between `SIGTERM` and `SIGKILL` for containers that Durable Objects manage, so the wait is short, and the saves each minute bound what a session loses if `SIGKILL` comes first. The router then restarts those runs in a new container. See [Routing & Deliveries](./routing-and-deliveries.md). If a heartbeat doesn't reach the router, the router marks the run lost 5 minutes after its last heartbeat.

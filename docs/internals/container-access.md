# Container Access

`factory container ssh` and `factory container resume` connect a person's terminal to a container instance. The router checks the person's roles, and the hub provider's deployer wakes the instance and says how to connect.

```mermaid [Opening a shell]
sequenceDiagram
  participant CLI as factory CLI
  participant Router
  participant Deployer as DeployerWorker
  participant Outpost as Outpost Worker
  participant DO as Instance Durable Object
  participant Runner

  CLI->>Router: POST /admin/shell
  Router->>Router: authorize(containers:ssh), mint tokens
  Router->>Deployer: shell(request)
  Deployer->>Outpost: POST /shell (signed)
  Outpost->>DO: shell(request)
  DO->>DO: startAndWaitForPorts(credentials)
  DO->>Runner: POST /attach
  Runner-->>DO: the lease's script
  DO-->>Deployer: Durable Object ID, runner's answer
  Deployer-->>Router: argv, env, lease, leaseMs
  Router-->>CLI: the deployer's answer and a lease token
  CLI->>CLI: run argv (ssh through wrangler)
```

## Router routes

Each route takes the admin session as `authorization: Bearer <session>`, except renewals and releases, which take the lease token instead. Each answers JSON. The answer types are exported from `@notation/factory/router`, and `ShellRequest`, `ReleaseRequest` and `ShellAccess` from `@notation/factory`.

| Route | Permission | Body | Answer |
| :--- | :--- | :--- | :--- |
| `GET /admin/serves?repo=<owner/name>` | Signed in, and `containers:ssh`, `sessions:resume` or `jobs:pause` to get `serves: true` | | `ServesResult`: `{ repo, serves, containers }` |
| `GET /admin/instances?repo=<owner/name>[&container=<id>]` | `containers:ssh` | | `InstancesResult`: `{ instances: Instance[] }` |
| `POST /admin/shell` | `containers:ssh` | `{ repo, container, name, command? }`, from `ShellRequest`, or `LeaseRequest` to renew: `{ lease }` | `LeaseAccess` |
| `POST /admin/release` | `containers:ssh` | `LeaseRequest` | `{ ok: true }` |
| `GET /admin/sessions?repo=<owner/name>` | `sessions:resume` | | `SessionsResult`: `{ sessions: SessionInfo[] }`, the latest dispatch first |
| `GET /admin/sessions/<id>` | `sessions:resume` | | `SessionInfo` |
| `POST /admin/sessions/<id>/resume` | `sessions:resume` | `{}`, or `LeaseRequest` to renew | `LeaseAccess` |
| `POST /admin/sessions/<id>/release` | `sessions:resume` | `LeaseRequest` | `{ ok: true }` |
| `GET /s/<id>` | None | | An HTML page that says how to resume the session. It doesn't look the session up, so it doesn't show which IDs exist |

- `name` is `worktree:<branch>` or `scratch:<conversation>`.
- `/admin/serves` answers `serves: false` and no containers unless a role lets the person use `containers:ssh`, `sessions:resume` or `jobs:pause` on the repo. It answers the same for a repo without an outpost, without asking the platform about roles. It answers 502 if the hub has an outpost for the repo and the platform can't say.
- Without `container`, `/admin/instances` lists the instances of each of the outpost's containers.
- `SessionInfo` is the session's record, `{ id, repo, conversation, agent, container, instance, at?, runtimeSession? }`, with its `url` and `resumable`. `at` is when the router last dispatched a run for the session. A session is resumable once a run has reported the runtime's session ID.
- The session routes answer 404 both for a session that doesn't exist and for one that the person may not resume, so nobody learns which IDs exist.
- `ShellAccess` is `{ argv, env?, lease, leaseMs, notes? }`. The CLI runs `argv` with `env` added, attached to the terminal. `notes` say what the instance couldn't restore. `LeaseAccess` is `ShellAccess` with `leaseToken`, which only the first answer has.
- `leaseMs` is how long the lease lasts from when the CLI gets the answer. It is a duration, not a time, so the CLI's clock doesn't have to agree with the hub's.
- The CLI asks again with `lease` before `leaseMs` have passed, for as long as the connection is open, and calls the release route when it disconnects. If the answer is 410, the instance no longer has the lease, so the CLI ends the connection and says that the session was detached.
- A renewal or a release takes the lease token as `authorization: Bearer <leaseToken>`, and never the admin session, so the CLI never has to open the browser to sign in while it is connected, and a connection can outlive the 4-hour admin session. The token is signed with the `router:lease` key. It names the person, the repo, the container, the instance, the lease, and the session for a resume. The router takes the repo, container and instance from the token, not the body, so a resume's renewals and release reach the instance that holds the lease, even if a later run moved the session to another instance. On each renewal, the router checks the person's roles in the config again. A release only needs the token, so a release still ends the lease when the platform can't answer a role check. A renewal doesn't read the session's record or agent again, since the runner already has the session for a lease that it holds. A token lasts 24 hours (`LEASE_TOKEN_TTL_MS`), so no connection is renewed for longer than that.

Errors are `{ error }`, with the message to show:

| Status | Meaning |
| :--- | :--- |
| 400 | The request is malformed, such as a name that isn't an instance name |
| 401 | No session, or an expired one. For a renewal or a release, no lease token for that lease, or an expired one |
| 403 | No role grants the permission on the repo. The session routes answer 404 instead |
| 404 | The hub has no outpost for the repo, or no such container, agent or session |
| 409 | The session has no runtime session yet, or the instance refused the connection because a run or another session uses the worktree |
| 410 | A renewal names a lease that the instance no longer has, because it lapsed or the container slept |
| 422 | The session's runtime has no interactive interface |
| 501 | The hub's deployer has no `instances`, `shell` or `release` |
| 502 | The deployer or the platform failed. The message says why, such as a container at its maximum instances |

Before it calls `shell`, the router mints the same tokens as for a run: a read-only clone token and a token for each of the container's policies. It mints them again on each renewal. Each renewal costs a new set of scoped tokens, and Factory accepts that cost. It adds them to the `ShellRequest`, with the container's runtimes and files, and for a resume, the session's conversation, the agent's config and the runtime's session ID. The deployer's `shell` resolves to `"lapsed"` for a renewal of a lease that the instance no longer has, and the router answers 410. It resolves to a `ShellRefusal`, `{ refused, error }`, when the runner refuses the connection with 409 or 422, and the router answers with that status.

## Runner leases

The runner's `POST /attach` gets the container ready for a connection under a lease, and `POST /release` ends one. `GET /status` answers `{ active, leases }`.

An attach does the following:

1. Writes the tokens, updates the repo's clone, and checks out the worktree. If the worktree isn't checked out, it is restored from its last snapshot.
2. Writes the container's files, and writes the credentials to `/data/shell/env` as `export` lines, with `PATH`, `FACTORY_TOKEN_FILE`, the runner's `HOME`, and `USER` and `LOGNAME` set to `factory`. `setpriv`, and some versions of `runuser` and `su`, keep root's values of those three, so the file sets them. Only `factory` can read the file.
3. For a session, restores the transcript and writes the session file, so the next run resumes the same session. It gets the runtime's `interactive` command, with the agent's config directory in the environment. The runner passes `interactive` the agent's config and the agent's own system prompt, but not the runner's, which is for headless runs.
4. Writes the lease's script to `/data/shell/leases/<lease>`, which only `factory` can read, and answers with its path. The script exports `FACTORY_LEASE=<lease>`, sources `/data/shell/env`, and changes to the worktree. Then it runs its arguments if it has any, or else the session's `interactive` command, or else `bash` or `sh`. The command is in the script so that the SSH command stays short. A system prompt and a settings file in the command could pass Linux's limit of 128 KiB on one argument.

A second attach with the same lease renews it, and writes the new tokens. A lease ends when it lapses, after `LEASE_MS` (5 minutes) without a renewal, or on release. A renewal has `renew: true`. If the runner no longer has the lease, it answers 410 and doesn't attach again, so a lapsed session doesn't take its worktree back while runs use it.

A session's lease holds its worktree. It takes the worktree's turn in the worktree lock, so new runs in the worktree wait, and each one posts a notice once that someone has the session open. An attach for a session fails with 409 if a run is in progress in the worktree, or another session is open in it. While the lease lasts, the runner saves the worktree and the session every `SAVE_INTERVAL_MS`. When the lease ends, it saves them again and frees the worktree. A shell's lease holds nothing and saves nothing.

When a lease ends, by lapse, release or `SIGTERM`, the runner first stops the processes that the connection started. It finds them by `FACTORY_LEASE=<lease>` in `/proc/<pid>/environ`, so it stops only the processes that keep `FACTORY_LEASE` in their environment. A process that the connection started with `env -i`, or one that removes the variable, keeps running. The runner sends the processes that it found `SIGTERM`, and sends `SIGKILL` to those still running 10 seconds later. For a session, this happens before the final save, so a run that waits for the worktree doesn't resume the session while the old interface still writes to it. Then the runner deletes the lease's script.

When the container gets `SIGTERM`, the runner ends each lease, which saves each resumed session. It waits up to `STOP_SAVE_TIMEOUT_MS` (2 minutes) for those saves. Cloudflare documents no time between `SIGTERM` and `SIGKILL` for containers that Durable Objects manage, so the wait is short. If `SIGKILL` comes first, the session loses only what changed since its last save, which was at most `SAVE_INTERVAL_MS` (1 minute) before.

## Cloudflare

The outpost Worker takes `POST /instances`, `POST /shell` and `POST /release` from the deployer. Each is signed with the `outpost-access:<worker>` key over `${timestamp}.${path}.${body}`, so a request signed for one path can't be sent to another.

Durable Objects can't be listed, so each instance records its name, its Durable Object ID and the time in the storage of the `STATE_INSTANCE` object when it takes a run or a connection. `POST /instances` reads that record, and asks each instance whether its container runs. It deletes the records of instances that no run or connection has used for 30 days.

The deployer sends a renewal to the outpost Worker with `renew: true`. The instance answers `{ lapsed: true }` without starting the container if the container is asleep, or if the runner answers 410. A renewal doesn't fetch the credentials again, since the container already has them. If the runner answers 409 or 422, the instance answers `{ refused, error }` with that status.

The instance's `shell` starts the container with the same credentials as a run, and fails with a message if Cloudflare has no instance for it, such as when the container already runs `maxInstances` instances. `onActivityExpired` keeps the container awake while the runner holds a lease, because an SSH connection doesn't count as activity.

The deployer answers with this `argv`:

```sh
ssh -o "ProxyCommand=<proxy> %h" -o StrictHostKeyChecking=no \
  -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR [-t] \
  cloudchamber@<Durable Object ID> -- '<remote command>'
```

`<proxy>` runs `cf containers ssh <id> --stdio` if the `cf` CLI is on the person's `PATH`, or else `wrangler containers ssh <id>`, which proxies over stdio when its output isn't a terminal. With neither, it exits with a message. An instance that was just woken can refuse SSH for a few seconds after its runner is ready, with `INSTANCE_NOT_READY`, so the CLI runs the command again when it exits 255 within 5 seconds, for up to 30 seconds.

- `-t` is there for an interactive shell or a resume, and left out when the person gives a command, so its output can be piped.
- If the session runs as root, the remote command becomes `factory` with `runuser`, `setpriv` or `su`, whichever the image has. Without any of them, it exits with a message. It then runs the lease's script with `sh`, with the person's command as its arguments. If it can't read the script, because the session runs as another user, it exits with a message and runs nothing.
- For an interactive shell or interface, `runuser` and `su` run with `--pty`, and the command sets `TERM`, which the SSH session leaves unset. The SSH session's terminal isn't the controlling terminal of the process that `runuser` starts, so without a new terminal bash has no job control and full-screen interfaces can't take the terminal. `setpriv` has no `--pty`, so on an image with only `setpriv` and no `setsid` an interactive shell has no job control.
- For an interactive shell or interface, the command also runs the shell or the user switch with `setsid -w -c`, if the image has util-linux's `setsid`. This makes the SSH session's terminal their controlling terminal. `runuser` and `su` then get SIGWINCH when the person resizes their terminal, and pass the new size to the terminal they opened. Without it, the interface keeps the size it started with. With `setpriv`, the shell gets job control. `-w` waits for the command, so its exit code still reaches `ssh`. The command first runs `setsid -w -c true`, and leaves `setsid` out if that fails, which it does when another session already controls the terminal.
- `env` has `CLOUDFLARE_ACCOUNT_ID`, so that wrangler doesn't ask which account to use.
- `argv` goes through `ssh` rather than `wrangler containers ssh` alone, because wrangler drops the remote command's exit code.

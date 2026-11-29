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
  Runner-->>DO: cwd, envFile, command
  DO-->>Deployer: Durable Object ID, runner's answer
  Deployer-->>CLI: argv, env, lease, leaseUntil
  CLI->>CLI: run argv (ssh through wrangler)
```

## Router routes

Each route takes the admin session as `authorization: Bearer <session>` and answers JSON. The answer types are exported from `@notation/factory/router`, and `ShellRequest`, `ReleaseRequest` and `ShellAccess` from `@notation/factory`.

| Route | Permission | Body | Answer |
| :--- | :--- | :--- | :--- |
| `GET /admin/serves?repo=<owner/name>` | Signed in | | `ServesResult`: `{ repo, serves, containers }` |
| `GET /admin/instances?repo=<owner/name>[&container=<id>]` | `containers:ssh` | | `InstancesResult`: `{ instances: Instance[] }` |
| `POST /admin/shell` | `containers:ssh` | `{ repo, container, name, command?, lease? }`, from `ShellRequest` | `ShellAccess` |
| `POST /admin/release` | `containers:ssh` | `ReleaseRequest`: `{ repo, container, name, lease }` | `{ ok: true }` |
| `GET /admin/sessions?repo=<owner/name>` | `sessions:resume` | | `SessionsResult`: `{ sessions: SessionInfo[] }` |
| `GET /admin/sessions/<id>` | `sessions:resume` | | `SessionInfo` |
| `POST /admin/sessions/<id>/resume` | `sessions:resume` | `{ lease? }` | `ShellAccess` |
| `POST /admin/sessions/<id>/release` | `sessions:resume` | `{ lease }` | `{ ok: true }` |
| `GET /s/<id>` | None | | An HTML page that says how to resume the session. It doesn't look the session up, so it doesn't show which IDs exist |

- `name` is `worktree:<branch>` or `scratch:<conversation>`.
- `/admin/serves` answers `serves: false` and no containers unless a role grants `containers:ssh` or `sessions:resume` on the repo. It reads only the config, and doesn't check whether the role matches the person.
- Without `container`, `/admin/instances` lists the instances of each of the outpost's containers.
- `SessionInfo` is the session's record, `{ id, repo, conversation, agent, container, instance, runtimeSession? }`, with its `url` and `resumable`. A session is resumable once a run has reported the runtime's session ID.
- `ShellAccess` is `{ argv, env?, lease, leaseUntil, notes? }`. The CLI runs `argv` with `env` added, attached to the terminal. `notes` say what the instance couldn't restore.
- The CLI asks again with `lease` before `leaseUntil`, for as long as the connection is open, and calls the release route when it disconnects. If the answer is 410, the instance no longer has the lease, so the CLI ends the connection and says that the session was detached.

Errors are `{ error }`, with the message to show:

| Status | Meaning |
| :--- | :--- |
| 400 | The request is malformed, such as a name that isn't an instance name |
| 401 | No session, or an expired one |
| 403 | No role grants the permission on the repo |
| 404 | The hub has no outpost for the repo, or no such container, agent or session |
| 409 | The session has no runtime session yet |
| 410 | A renewal names a lease that the instance no longer has, because it lapsed or the container slept |
| 501 | The hub's deployer has no `instances`, `shell` or `release` |
| 502 | The deployer or the platform failed. The message says why, such as a container at its maximum instances |

Before it calls `shell`, the router mints the same tokens as for a run: a read-only clone token and a token for each of the container's code host policies. It mints them again on each renewal. It adds them to the `ShellRequest`, with the container's runtimes and files, and for a resume, the session's conversation, the agent's config and the runtime's session ID. The deployer's `shell` resolves to `"lapsed"` for a renewal of a lease that the instance no longer has, and the router answers 410.

## Runner leases

The runner's `POST /attach` gets the container ready for a connection under a lease, and `POST /release` ends one. `GET /status` answers `{ active, leases }`.

An attach does the following:

1. Writes the tokens, updates the repo's clone, and checks out the worktree. If the worktree isn't checked out, it is restored from its last snapshot.
2. Writes the container's files, and writes the credentials to `/data/shell/env` as `export` lines, with `PATH` and `FACTORY_TOKEN_FILE`. Only `factory` can read the file.
3. For a session, restores the transcript and writes the session file, so the next run resumes the same session. It answers with the runtime's `interactive` command, with the agent's config directory in the environment.

A second attach with the same lease renews it, and writes the new tokens. A lease ends when it lapses, after `LEASE_MS` (5 minutes) without a renewal, or on release. A renewal has `renew: true`. If the runner no longer has the lease, it answers 410 and doesn't attach again, so a lapsed session doesn't take its worktree back while runs use it.

A session's lease holds its worktree. It takes the worktree's turn in the worktree lock, so new runs in the worktree wait, and each one posts a notice once that someone has the session open. An attach for a session fails with 409 if a run is in progress in the worktree, or another session is open in it. While the lease lasts, the runner saves the worktree and the session every `SAVE_INTERVAL_MS`. When the lease ends, it saves them again and frees the worktree. A shell's lease holds nothing and saves nothing.

## Cloudflare

The outpost Worker takes `POST /instances`, `POST /shell` and `POST /release` from the deployer. Each is signed with the `outpost-access:<worker>` key over `${timestamp}.${path}.${body}`, so a request signed for one path can't be sent to another.

Durable Objects can't be listed, so each instance records its name and Durable Object ID in the storage of the `STATE_INSTANCE` object when it takes a run or a connection. `POST /instances` reads that record, and asks each instance whether its container runs.

The deployer sends a renewal to the outpost Worker with `renew: true`. The instance answers `{ lapsed: true }` without starting the container if the container is asleep, or if the runner answers 410.

The instance's `shell` starts the container with the same credentials as a run, and fails with a message if Cloudflare has no instance for it, such as when the container already runs `maxInstances` instances. `onActivityExpired` keeps the container awake while the runner holds a lease, because an SSH connection doesn't count as activity.

The deployer answers with this `argv`:

```sh
ssh -o "ProxyCommand=wrangler containers ssh %h" -o StrictHostKeyChecking=no \
  -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR [-t] \
  cloudchamber@<Durable Object ID> -- '<remote command>'
```

- `-t` is there for an interactive shell or a resume, and left out when the person gives a command, so its output can be piped.
- The remote command becomes `factory` with `runuser` if the session runs as root, sources `/data/shell/env`, changes to the worktree, and runs the command, the runtime's interactive command, or `bash`.
- `env` has `CLOUDFLARE_ACCOUNT_ID`, so that wrangler doesn't ask which account to use.
- `argv` goes through `ssh` rather than `wrangler containers ssh` alone, because wrangler drops the remote command's exit code.

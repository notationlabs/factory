# `@notation/factory-cli`

The `factory` binary manages Notation Factory hubs from a hub repository, connects subscriber repositories to a hub, and connects the terminal to an outpost's container instances. It has `infra`, `repo` and `container` subcommands.

## Installation

```bash [Terminal]
@pm.add("-g @notation/factory-cli")
```

The CLI runs on Node 22.18 or later. Hub lifecycle commands (`infra up`, `infra upgrade-state` and `infra down`) run the `notation` command that the hub's `@notation/cli` installs.

Repository commands (`repo install`, `repo status` and `repo uninstall`) require GitHub CLI (`gh`) and git.

Container commands (`container ssh` and `container resume`) run the command that the hub's deployer answers with. On Cloudflare that needs OpenSSH, and the `cf` CLI or `wrangler`. If the connection fails as it starts, with `ssh`'s exit code 255, the CLI tries again for up to 30 seconds, since a woken instance can take a few seconds to accept SSH.

In a terminal, the CLI prints colours and symbols like the `notation` command does. Set `NO_COLOR=1` to turn them off. Output to a pipe or a file is always plain, unless `FORCE_COLOR` is set.

## `factory infra`

Run `factory infra up`, `factory infra upgrade-state` and `factory infra down` from the directory containing `factory.infra.ts`. The other commands run from any directory.

`status` and `replay` call the first of `--hub <url>`, `router` in the current directory's `factory.config.ts`, `hub` in the outpost's `.factory/config.ts`, and the only hub in `~/.config/notation-factory/sessions.json`, whether or not its session has expired. No hub, or more than one in that file, is an error.

### `factory infra up`

Deploys the hub by invoking `notation deploy` with optional `--credential` pass-through flags and any `loadEnv` wrapper from `factory.config.ts`:

```bash [Terminal]
factory infra up [--dry-run] [--credential <id>.<credential>@<hash>=<var>]
```

| Flag | Behavior |
| :--- | :--- |
| `--dry-run` | Runs `notation plan` instead of `notation deploy` |
| `--credential <spec>` | Repeatable credential override passed verbatim to `notation` |

### `factory infra upgrade-state`

Creates or upgrades the managed state store in `notation.config.ts` by invoking `notation state deploy`, with any `loadEnv` wrapper from `factory.config.ts`. It takes no flags, and fails if `state` isn't a managed store, such as with `sqlite()`:

```bash [Terminal]
factory infra upgrade-state
```

### `factory infra status`

Calls `GET /admin/repos` and `GET /admin/deliveries` on the hub, printing each repository's latest deploy status, each container's latest image build, and failed deliveries from the last 7 days. The router answers only the repos where a role grants `deploys:read` or `deliveries:read`, so either list may be empty.

### `factory infra replay`

Retries failed deliveries via `POST /admin/replay` on the hub:

```bash [Terminal]
factory infra replay [<connection>/<id>] [--hub <url>]
```

Omitting the argument replays every currently failed delivery. When naming a specific `<delivery>` that is no longer marked failed, or that is in a repo where no role grants `deliveries:replay`, the router answers it as skipped, and the command exits with status `1`.

### `factory infra down`

Destroys the hub:

```bash [Terminal]
factory infra down [--dry-run] [--yes]
```

1. Runs `notation plan --json`, and prints the resources that exist, which are the ones to delete. It also prints the repos with an outpost, if `factory.config.ts` has `router` and you're signed in to that hub.
2. Prints the resources that it doesn't delete, and why.
3. Asks you to type `yes`.
4. Runs `notation destroy --yes`.

| Flag | Behavior |
| :--- | :--- |
| `--dry-run` | Stops after printing what it would delete |
| `--yes` | Destroys the hub without the preview or the question. Without a terminal, such as in CI, the command fails unless you pass it |

### `factory infra sign-in`

Signs in to the router at `<url>` in the browser and caches the session, even when a session is already cached:

```bash [Terminal]
factory infra sign-in <url>
```

## `factory repo`

Run `factory repo` commands inside an outpost repository directory containing `.factory/infra.ts`, or anywhere inside its git working tree.

### `factory repo install`

Guides GitHub App installation for every `github/ConnectionRef` referenced in `.factory/infra.ts` and waits up to 2 minutes for `FACTORY_STATUS` to update. It refuses an App that lacks events or permissions that the outpost needs. If the deploy fails with a page that fixes it, it opens the page and waits up to 15 minutes for the next deploy:

```bash [Terminal]
factory repo install [--repo <owner/name>]
```

### `factory repo status`

Reads `gh variable get FACTORY_STATUS --repo <repo>` and prints the latest deploy status and its warnings, exiting with status `1` if `state` is `"failed"`.

### `factory repo uninstall`

```bash [Terminal]
factory repo uninstall [--repo <owner/name>] [--hub <url>]
```

1. Finds the hub that serves the repo: `--hub`, then `hub` in `.factory/config.ts`, then the hub that you're signed in to that serves it.
2. Opens the settings page of each GitHub App's installation. If you aren't an owner of the org, GitHub doesn't show the page to the CLI, and it opens the App's list of accounts instead.
3. Asks the hub's `GET /admin/serves` every 3 seconds until it no longer serves the repo, for up to 15 minutes.
4. Deletes the repo's `FACTORY_STATUS` variable.

## `factory container`

Run `factory container` commands inside an outpost repository, or anywhere with `--repo`. Each call uses the admin session.

### `factory container ssh`

```bash [Terminal]
factory container ssh [--repo <owner/name>] [--container <name>]
                      [--branch <branch> | --conversation <id>] [--hub <url>] [-- <cmd...>]
```

| Flag | Behavior |
| :--- | :--- |
| `--repo <owner/name>` | Defaults to `repo` in `.factory/config.ts`, then the `origin` remote |
| `--container <name>` | Required when `GET /admin/serves` lists more than one container for the outpost |
| `--branch <branch>` | Instance `worktree:<branch>` |
| `--conversation <id>` | Instance `scratch:<id>`. Fails with `--branch` |
| `--hub <url>` | The router URL |
| `-- <cmd...>` | Sent as `command` in `POST /admin/shell`. The CLI exits with the remote command's exit code |

Without `--branch` or `--conversation`, the CLI lists `GET /admin/instances` and asks for a number. It fails when stdin isn't a terminal.

Needs `containers:ssh` on the repository.

### `factory container resume`

```bash [Terminal]
factory container resume [<session>] [--repo <owner/name>] [--hub <url>]
```

`<session>` is a session ID or a URL of the form `https://<router>/s/<id>`, whose origin is the hub. The CLI uses that origin only if it is the origin of `--hub` or of `hub` in `.factory/config.ts`, or has an entry in `~/.config/notation-factory/sessions.json`, expired or not. Otherwise it fails before it calls the hub, and says to run `factory infra sign-in <origin>` if you trust it. Without `<session>`, the CLI lists the sessions from `GET /admin/sessions` that are `resumable`, newest first, with the age of each one's last run, and asks for a number.

Needs `sessions:resume` on the session's repository.

### Hub discovery

The container and jobs commands use the first of `--hub`, then `hub` in `.factory/config.ts`, then the one hub with an unexpired cached session whose `GET /admin/serves` answers `serves: true`. A hub answers `serves: false` unless a role in its config lets the signed-in person use `containers:ssh`, `sessions:resume` or `jobs:pause` on the repository. Cached hubs are asked in parallel, without opening the browser. A hub that fails to answer counts as not serving the repository. No serving hub, or more than one, is an error.

### Leases

The CLI runs `argv` with `env` added and inherited stdio. It counts each answer's `leaseMs` from when the answer arrives, and renews the lease at half the time left, with at least 10 seconds between attempts, and keeps retrying after a failed renewal. Renewals and the release send the lease token from the first answer in place of the admin session, so they never open the browser to sign in. If a renewal answers 410, the instance no longer has the lease. If it answers 401 or 403, the lease token expired after 24 hours or no role allows the connection any more. In each case the CLI stops renewing, sends SIGTERM to the command, says that the session was detached and why, and doesn't release the lease. It ignores SIGINT while the command runs, since the terminal sends it to the command, and passes SIGTERM and SIGHUP to the command. When the command exits, it waits for a renewal in flight, releases the lease, and exits with the command's exit code, or 128 plus the signal number.

## `factory jobs`

### `factory jobs pause` and `factory jobs resume`

```bash [Terminal]
factory jobs pause [--repo <owner/name>] [--issue <number>] [--hub <url>]
factory jobs resume [--repo <owner/name>] [--issue <number>] [--hub <url>]
```

[Pause or resume](../core/jobs.md#pause-and-resume-jobs) the jobs of an issue, or of the whole repository without `--issue`. `pause` lists the queued jobs that it applies to, the agents that are still running, and the locks that each job keeps. `resume` says which jobs are still paused, because the issue or the repository is paused too. If the repository no longer has an outpost, pass `--hub` to resume its jobs, which ends them.

Needs `jobs:pause` on the repository. The commands find the hub as [the container commands do](#factory-container-hub-discovery).

## Config files and sessions

| File | Schema |
| :--- | :--- |
| `factory.config.ts` | `{ router?: string; loadEnv?: string }` |
| `.factory/config.ts` | `{ repo?: string; githubApps?: Record<string, number>; hub?: string }` |

Hub admin commands cache signed operator sessions (4-hour lifetime, refreshed automatically within 5 minutes of expiry via `http://127.0.0.1:47219/callback`) in `~/.config/notation-factory/sessions.json` with mode `0600`.

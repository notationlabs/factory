# CLI Reference

The `factory` CLI deploys and inspects Notation Factory hubs from your infrastructure repository, subscribes outpost repositories to them, and connects your terminal to an outpost's containers.

```sh [Terminal]
@pm.add("-g @notation/factory-cli")
```

Factory requires Node 22.18 or later. Infrastructure commands run from the directory containing `factory.infra.ts`, while repository commands run anywhere inside an outpost repository containing `.factory/infra.ts`. `factory infra status`, `replay` and `sign-in` run from any directory.

Add `--help` or `-h` to any command to print the usage without running the command. A command fails before it does anything if you pass a flag or argument that it doesn't take.

## Configuration files

Each repository type reads an optional TypeScript config file alongside its `infra.ts` entrypoint.

### Hub config (`factory.config.ts`)

Place `factory.config.ts` beside `factory.infra.ts` in your infrastructure repository:

```ts [factory.config.ts]
export default {
  loadEnv: "op run --env-file .env --",
  router: "https://acme--prod--router.your-subdomain.workers.dev",
};
```

| Field | Behavior |
| :--- | :--- |
| `loadEnv` | Command prefix executed before `factory infra up` and `factory infra down` |
| `router` | Hub router URL used by `factory infra status` and `factory infra replay` in this directory. See [Finding the hub](#hub-commands-finding-the-hub) |

`factory infra up` prints the router URL when creating the router or when its URL changes.

### Outpost config (`.factory/config.ts`)

Place `.factory/config.ts` beside `.factory/infra.ts` in each subscribed repository:

```ts [.factory/config.ts]
export default {
  githubApps: { gh: 123456 },
  repo: "acme/webapp",
  hub: "https://acme--prod--router.your-subdomain.workers.dev",
};
```

| Field | Behavior |
| :--- | :--- |
| `githubApps` | Maps each GitHub connection name in `.factory/infra.ts` to its numeric App ID |
| `repo` | Explicit `owner/name` override when the git `origin` remote points elsewhere |
| `hub` | The hub's router URL, which the container commands, `factory infra status` and `factory infra replay` call. See [Finding the hub](#container-commands-finding-the-hub) |

The remote deployer evaluates `.factory/infra.ts` and ignores `.factory/config.ts`. Set `repo` when `.factory/` lives inside a subdirectory rather than the git repository root.

## Hub commands

Run `factory infra up` and `factory infra down` from the root of your hub's infrastructure repository. The other `factory infra` commands talk to the running hub, so you can run them from any directory.

### Finding the hub

`factory infra status` and `factory infra replay` use the first of these:

1. The `--hub <url>` flag.
2. `router` in `factory.config.ts`, in the current directory.
3. `hub` in `.factory/config.ts`, when you are in an outpost repository.
4. The hub that you have signed in to before, even if the session has expired. The command then signs you in again.

If you have signed in to more than one hub, the command lists them and says to pass `--hub`.

### `factory infra up`

Deploy or update the hub, write vault secrets, and trigger the router to redeploy all allowed repositories asynchronously:

```sh [Terminal]
factory infra up [--dry-run] [--credential <id>.<credential>@<hash>=<var>]
```

| Flag | Behavior |
| :--- | :--- |
| `--dry-run` | Prints planned infrastructure changes without modifying cloud resources |
| `--credential` | Supplies a manually rotated credential using `<id>.<credential>@<hash>=<var>` |

`factory infra up` uses your local cloud credentials and the router's sync key, so it requires no interactive operator sign-in once initial browser prompts complete.

### `factory infra upgrade-state`

Upgrade the hub's [state store](./cloudflare.md#state-store-upgrade-the-store) to the version of the installed `@notation/*` packages:

```sh [Terminal]
factory infra upgrade-state
```

Run it before `factory infra up` when a Factory release says that it needs a newer store. `factory infra up` creates the store on the first deploy, but doesn't upgrade it.

### `factory infra status`

Sign in and print each repository's last deploy status, container build status, and any deliveries that failed in the last 7 days. The command lists deploys only for the repos where a role grants you `deploys:read`, and failed deliveries only for the repos where a role grants you `deliveries:read`. Without such a role, the lists are empty:

```sh [Terminal]
factory infra status [--hub <url>]
```

`factory infra status` queries the router directly and requires no cloud provider credentials.

### `factory infra replay`

Retry all failed deliveries from the last 7 days, or target one specific delivery by its `<connection>/<id>` identifier from `factory infra status`:

```sh [Terminal]
factory infra replay [<delivery>] [--hub <url>]
```

Replaying evaluates against each repository's current outpost configuration. The command replays only the deliveries of repos where a role grants you `deliveries:replay`, and skips the others.

### `factory infra sign-in`

Sign in to the hub whose router is at `<url>`, and cache the session. The command signs in again even when a session is cached:

```sh [Terminal]
factory infra sign-in <url>
```

The container commands ask each hub that you are signed in to whether it serves the repository. See [Finding the hub](#container-commands-finding-the-hub).

### `factory infra down`

Destroy the hub's Deployer, Router, outpost Workers, container applications, and vault secrets:

```sh [Terminal]
factory infra down --dry-run
factory infra down
```

The command lists what it deletes and what it leaves in place, and asks you to type `yes`. `--dry-run` only prints the lists, and `--yes` skips the question. Work in the outposts' containers that isn't pushed is lost.

Factory can't delete the hub's GitHub App or its Cloudflare builds token. `factory infra down` opens the page of each in your browser, so that you can delete them there.

## Repository commands

Run `factory repo` commands inside a subscriber repository with `.factory/infra.ts`. The commands read GitHub metadata using `gh` or `GH_TOKEN`.

### `factory repo install`

Check that each GitHub App configured in `.factory/config.ts` has the events and permissions that the outpost needs, open its GitHub installation page for the repository, and wait up to 2 minutes for the hub to write `FACTORY_STATUS`:

```sh [Terminal]
factory repo install [--repo <owner/name>]
```

Pass `--repo <owner/name>` to override `.factory/config.ts` and the git `origin` remote. GitHub sends an installation event only for new installations – if the App is already installed on the repository, push a change under `.factory/` on the default branch instead. If the deploy fails for a reason that you can fix on GitHub, the command opens the page and waits up to 15 minutes for the hub to deploy again.

### `factory repo status`

Fetch and print the repository's `FACTORY_STATUS` variable written by the hub:

```sh [Terminal]
factory repo status [--repo <owner/name>]
```

Exits with a non-zero code when the repository's last outpost deploy failed.

### `factory repo uninstall`

Remove the repository from its hub:

```sh [Terminal]
factory repo uninstall [--repo <owner/name>] [--hub <url>]
```

GitHub lets only a person remove an App from a repository, so the command opens the page where you do it. It then waits up to 15 minutes for the hub to delete the outpost and its containers. Push the work in them that you want to keep first. You need a role on the hub that grants `containers:ssh`, `sessions:resume` or `jobs:pause` on the repository, which is how the command finds the hub. See [Finding the hub](#container-commands-finding-the-hub).

## Container commands

Run `factory container` commands inside an outpost repository, or anywhere with `--repo`. They need a role on the hub that grants `containers:ssh` or `sessions:resume` on the repository. See [`Access`](../reference/github.md#hub-classes-access).

### `factory container ssh`

Open a shell in a container instance, or run a command in it:

```sh [Terminal]
factory container ssh [--repo <owner/name>] [--container <name>]
                      [--branch <branch> | --conversation <id>] [--hub <url>] [-- <cmd...>]
```

| Flag | Behavior |
| :--- | :--- |
| `--repo` | The repository. Defaults to `repo` in `.factory/config.ts`, then the git `origin` remote |
| `--container` | The container. Needed only when the outpost has more than one |
| `--branch` | Picks the instance of the branch's worktree |
| `--conversation` | Picks the instance of the conversation's scratch worktree. Can't be used with `--branch` |
| `--hub` | The hub's router URL. See [Finding the hub](#container-commands-finding-the-hub) |
| `-- <cmd...>` | Runs `<cmd...>` instead of a shell. The CLI exits with its exit code |

Without `--branch` or `--conversation`, the CLI lists the container's instances that have run at least once, marks the running ones, and asks which one to use. An instance is named `worktree:<branch>` or `scratch:<conversation>`.

The hub wakes a sleeping instance, restores the worktree from its last save, and gives the container the same credentials as for a run. Changes that you make in the shell are not saved, and are lost when the instance sleeps, unless a run saves the worktree first. If the container already runs its maximum number of instances, the command fails and says so.

### `factory container resume`

Open the agent's interactive interface on a session, in the session's worktree:

```sh [Terminal]
factory container resume [<session>] [--repo <owner/name>] [--hub <url>]
```

`<session>` is a session ID, such as `k7m2q9`, or a session URL, such as `https://<router>/s/k7m2q9`. The footer of each reply shows both. A URL names its hub, so the CLI doesn't look for one. Without `<session>`, the CLI lists the repository's sessions that can be resumed, the one with the latest run first, with how long ago that run was. It asks which one to use.

The CLI runs the command that the hub answers with, so it uses the hub of a session URL only if you chose that hub: it is `--hub`, `hub` in `.factory/config.ts`, or a hub that you have signed in to before with `factory infra sign-in`. For another hub, the command fails and names the hub. If you trust it, run `factory infra sign-in <url>` with the hub's URL, and run the command again. This stops a session URL in an issue from running commands on your machine or from asking you to sign in to a hub that you don't know.

The hub restores the worktree and the agent's transcript before you attach. While you are attached, new runs in the worktree wait, and each one posts a notice once. The worktree and the transcript are saved every minute and when you disconnect, and the next run continues from your session.

### Connecting

Both commands do the following:

1. Ask the hub for the command that connects to the instance, and print the hub's notes on what the instance couldn't restore.
2. Run the command attached to the terminal. On Cloudflare it is `ssh` through `cf containers ssh`, or `wrangler containers ssh` if you don't have `cf`. So it needs OpenSSH, the `cf` CLI (`npm install -g cf`, then `cf auth login`) or `wrangler` (`npm install -g wrangler`, then `wrangler login`) on your `PATH`, and your public key in `cloudflare.Deployer`'s `authorizedKeys`. See [Cloudflare](../reference/cloudflare.md).
3. Ask the hub again before the instance's lease lapses, every 2.5 minutes, so that the instance stays awake.
4. Release the lease when the command exits, including on Ctrl-C and SIGTERM, and exit with the command's exit code.

If the CLI can't release the lease, the instance stays awake until the lease lapses, 5 minutes after the last renewal.

If the CLI couldn't renew the lease in time and the lease lapsed, the hub answers that it no longer has the lease. The CLI then ends the command and says that the session was detached. Run the command again to connect again.

### Finding the hub

An outpost repository doesn't name its hub. The CLI uses the first of these:

1. The `--hub <url>` flag.
2. `hub` in `.factory/config.ts`.
3. The hub that says it serves the repository, out of the hubs that you have a cached session for. A hub says so only if one of its roles lets you use `containers:ssh`, `sessions:resume` or `jobs:pause` on the repository.

The CLI asks cached hubs without opening the browser. If no hub serves the repository, the command fails and says to sign in with `factory infra sign-in <url>`. If more than one does, it fails and says to pass `--hub`.

## Job commands

`factory jobs pause` stops the jobs of an issue, or of the whole repository, from starting another step. `factory jobs resume` continues them. See [Pause and resume jobs](./jobs.md#pause-and-resume-jobs).

```bash [Terminal]
factory jobs pause [--repo <owner/name>] [--issue <number>] [--hub <url>]
factory jobs resume [--repo <owner/name>] [--issue <number>] [--hub <url>]
```

They find the hub as the container commands do.

## Sign-in

`factory infra status`, `factory infra replay`, `factory infra sign-in` and the container commands authenticate against the hub's router via GitHub OAuth rather than cloud provider credentials:

```mermaid [Operator OAuth flow]
sequenceDiagram
  participant CLI as factory CLI
  participant Local as 127.0.0.1:47219
  participant Router as Hub Router
  participant GH as GitHub OAuth
  CLI->>Router: POST /admin/sign-in
  Router-->>CLI: GitHub authorize URL
  CLI->>GH: Open browser to authorize App
  GH-->>Local: Redirect to /callback with code
  CLI->>Router: POST /admin/session
  Router->>GH: Exchange code, read login and ID, revoke token
  Router-->>CLI: Signed session token (4-hour TTL)
```

The CLI binds `http://127.0.0.1:47219/callback` to receive the OAuth callback, so port 47219 must be free during sign-in. Anyone with a GitHub account can sign in, and the router returns a signed session token valid for 4 hours. The session doesn't grant anything itself. The router checks each request against the roles that `github.Access` declares, so a container command fails with 403 if no role grants its permission on the repository, and `factory infra status` lists nothing that no role lets you see.

Sessions are cached by router origin in `~/.config/notation-factory/sessions.json` with `0600` file permissions. The CLI reuses a cached session until 5 minutes before expiry and automatically re-authenticates if the router rejects a token.

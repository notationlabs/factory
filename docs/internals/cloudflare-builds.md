# Cloudflare Outpost Builds

Factory gives each `Container` in an outpost its own Cloudflare Worker, which hosts the container's Durable Objects. The deployer uses Notation to deploy these Workers. Each repo has an `OutpostDeployment` Durable Object, which runs Notation's engine and follows the builds.

```mermaid [Cloudflare outpost build pipeline]
flowchart LR
  Queue["RepoSync DO"] --> Deployer["Deployer Worker"]
  Deployer --> Deployment["OutpostDeployment DO"]
  Deployment <-->|State| Store["Notation state store"]
  Deployment -->|Git push| Artifacts["Artifacts repo"]
  Artifacts --> Builds["Workers Builds"]
  Builds --> Worker["Outpost Worker and container"]
  Deployment -->|Polls| Builds
  Deployment -->|POST /builds| Router["Router updates commit check + KV"]
```

## Resources

`packages/cloudflare/workers/outpost-resources.ts` defines four Notation resources for each container. Each one depends on those before it:

| Resource | What it is | What changes it |
| :--- | :--- | :--- |
| `Repo` | The Artifacts repo that holds the Worker's source | Never updated |
| `Worker` | The outpost Worker, which starts as a placeholder that answers 503, so that `DeliveryInbox` waits for the first build | Workers Builds deploys its code |
| `Source` | The hash of the files on the repo's `main` that the build depends on | A new hash pushes the files |
| `Trigger` | The Workers Builds trigger that builds each push with `npx wrangler deploy` | Never updated |

The Worker and the repo share the name `<prefix>-<sha256(repo/container)[0..12]>`. The name of the Cloudflare container application is the same, with consecutive hyphens collapsed.

On each deploy, Notation compares these resources with its state and with Cloudflare:

- An unchanged source makes no writes.
- A resource that someone deleted by hand is created again.
- A resource that exists but isn't in the state is taken over, by its name.
- The resources of a removed container are deleted.

Before a push, and before it deletes a Worker, the deployer cancels the Worker's builds and waits for them to stop. Otherwise an old build could deploy over the new source, or bring back the deleted Worker.

The source has all of `.factory/`, but `sourceHash` leaves out the files that the Dockerfile can't copy. `contextFiles` in `packages/cloudflare/lib/build-context.ts` finds those that it can. If it can't tell which files an instruction reads, for example because of a wildcard or a variable, it includes more files than the image needs. The files that the hash leaves out can be out of date in the Artifacts repo.

The source files aren't part of the state, which holds only their hash. `Source` reads the last push from the Durable Object's storage. If the build of that push failed or was cancelled, the hash reads as empty, so the next deploy pushes the source again.

`packages/cloudflare/workers/notation.ts` runs the engine, since `@notation/core` runs it only on Node. If the Durable Object restarts during a deploy, the next deploy waits up to 20 seconds for the first one's hold on the state to expire, and then finishes the work.

## Synthesized Artifacts repository

Using `isomorphic-git` over an in-memory `memfs` volume in `packages/cloudflare/workers/source-commit.ts`, the deployer pushes a single root commit on the main branch while preserving executable permissions:

| Path in Artifacts repo | Origin |
| :--- | :--- |
| `.factory/*` | Repository outpost files untouched |
| `factory-runtimes/<id>.sh` | Runtime `setup` scripts from bound `accounts` |
| `Dockerfile` | Container `image` or default Debian Dockerfile plus injected `factoryLayers` |
| `.env` | Sets `WRANGLER_DOCKER_BIN=./factory-docker` for Wrangler |
| `factory-docker` | Executable shell script that retries a push if Docker times out waiting for response headers |
| `wrangler.json` | Worker and container config with `no_bundle`, `max_instances` from `maxInstances`, `regions`, `sleepAfter`, and `rollout_active_grace_period`, which keeps a rollout from interrupting runs |
| `outpost.js` | Pre-bundled `outpost.gen.ts` hosting `OutpostContainer` |

Repository Dockerfiles only need project toolchains because `factoryLayers` appends the runtime environment in four steps:

- Switches to root and copies `bun` from `oven/bun:1-debian`.
- Installs `git` and CA certificates if missing.
- Executes each runtime setup script from `factory-runtimes/` and stops the build if any script fails.
- Records the container’s declared runtimes in `FACTORY_IMAGE_RUNTIMES` in the image. The Worker checks the runner’s `/status` response for the requested runtime before it posts a run.
- Drops to the non-root `factory` user with `HOME=/data/home` and exposes port 8080.

## Build reports

`OutpostDeployment` polls Workers Builds every 30 seconds, for up to 2 hours (`GIVE_UP_MS`), and posts a signed `BuildReport` to the router's `/builds` route when a build starts and stops. A report that fails is sent again for up to an hour.

A trigger doesn't build the push that came before it, so the deployer starts the first build through the API. It starts a build that fails again once, after 2 minutes. When a newer source replaces a running build, the old commit's check shows that the build was cancelled.

## Retries

The registry can store a layer before Docker times out waiting for its response. In that case, `factory-docker` retries `docker push` with the same tag after 30, 60 and 120 seconds. Docker can then skip the layers the registry has stored. Rebuilding the image can change the layer digests and force another upload. The script passes all other Docker commands straight through.

`RepoSync` tries a deploy that fails up to 8 times, over about an hour. Each failure shows on the repo. A config that can't be deployed, such as one that names a missing image, isn't tried again until the next push.

## Cleanup and idle sleep

Removing a repo destroys its Notation deployment. `factory infra down` doesn't use the outposts' state. It deletes each Worker whose name starts with the deployer's prefix, and the Artifacts namespace.

At runtime, `OutpostContainer` checks the runner status endpoint inside `onActivityExpired`, preventing idle sleep while active runs remain even after `sleepAfter` elapses.

## Sprites

When the hub names a container in `sprites`, its outpost Worker gets the var `SPRITE`, and `OutpostContainer` uses a `SpriteMachine` in place of its Cloudflare container. An instance that runs while this setting changes stays where it is until it stops. The Durable Objects, their names and the saved state are the same.

1. The Durable Object saves a random name and a random machine token, and then asks Fly.io for a Sprite with that name. So a restart of the object can't leave a Sprite that it doesn't know.
2. The Sprite runs `SUPERVISOR` from `sprite-supervisor.ts` as root. It gets the runner's credentials from the Worker's `/machine/start`, which answers only until the runner is ready. Fly.io's config of the Sprite has the machine token, and not these credentials.
3. The supervisor adds `state.factory`, `runner.factory` and the hub's services to `/etc/hosts`, and forwards their requests to `/machine/hosts/<host>/<path>` on the outpost Worker. The Worker checks the machine token, and calls the same handlers that Cloudflare's interception calls.
4. The supervisor starts the usual entrypoint. When it ends, the supervisor calls `/machine/ended`, and the object deletes the Sprite.

`checkSprite` runs every minute while the object has a Sprite. Its request to the runner keeps the Sprite awake. It deletes a Sprite that has had no work for `sleepAfter`, or that hasn't answered for 5 minutes. If the checks stop, such as when the outpost Worker is deleted, the Sprite goes to sleep after 15 minutes. It stays in the Fly.io organization until someone deletes it.

Cloudflare doesn't count Sprites towards `max_instances`, so the `outpost` object counts them. An instance that hasn't been checked for 15 minutes loses its place.

`pnpm test` runs the outpost Worker and the supervisor against a fake of Fly.io's API, in `e2e/sprites/`. It needs Bun.

## End-to-end tests

`pnpm test:e2e` deploys a hub to a real Cloudflare account, and tests its outposts there. The hub has the real router, deployer and state store. Its code host is `e2e/code-host.ts`, which serves the commits in `e2e/commits.ts` in place of GitHub, so the tests need no GitHub App. A test pushes a commit by sending its webhook to the router, and reads the deploy log and builds from the hub's KV.

The tests need these variables:

| Variable | What it is |
| :--- | :--- |
| `CLOUDFLARE_ACCOUNT_ID` | A Cloudflare account for tests |
| `CLOUDFLARE_API_TOKEN` | An API token for that account |
| `CLOUDFLARE_BUILDS_TOKEN` | A user API token with the permissions in [the Cloudflare page](../core/cloudflare.md) |

Each run has its own stage, which is in the name of each of its resources, and deletes its hub at the end. A run takes about 15 minutes, since the tests wait for real builds. If a run is cut off, run it again with `E2E_STAGE` set to the stage that it printed. The tests then use that hub, and delete it at the end.

## Durable Objects and state

The outpost Worker sends each run to the Durable Object named by `instanceName` in `packages/cloudflare/workers/outpost-api.ts`. The name is `worktree:<branch>` or `scratch:<conversation id>`. Each Durable Object has one container instance.

The state of all of a container's instances is saved under the same prefix. The prefix is the ID of the Durable Object named `outpost`, not each instance's own ID. The outpost Worker [checks which keys an instance can use](./worktree-and-session-state.md#which-keys-an-instance-can-use). Before each worktree had its own instance, every run went to that Durable Object, so state saved then is under the same key and stays readable.

When no instance is free, `@cloudflare/containers` retries for 5 minutes and then throws. `OutpostContainer.deliver` treats that error, and Cloudflare's rate-limit error, as a capacity error. It posts `capacityNotice` once, retries every 60 seconds, and gives up after 30 minutes with `capacityFailure`. The runner asks the router for new tokens before the run starts, so the wait doesn't need to fit within the hour that the dispatch tokens last.

`OutpostContainer.run` stores each run under `pending/<run id>` until `deliver` hands it to the runner or gives up. `@cloudflare/containers` runs scheduled calls one at a time, so a second run in the same worktree can wait behind the first. While `deliver` runs, it posts a heartbeat every 60 seconds for every pending run.

`deliver` gives the runner 60 seconds to accept a run. A healthy runner answers at once. If the runner doesn't answer in time, `deliver` posts a failure to the thread and moves on to the next run.

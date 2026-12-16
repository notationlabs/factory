# Cloudflare outpost builds

The hub deploys a private Worker with a Worker Loader, a `BuildWatch` Durable Object and one `OutpostDeployment` Durable Object that hosts a Node 24 Container. Both webhook changes and hub syncs enter the router's durable `RepoSync` queue. One alarm handles one repo, so cold starts and deployment leases can outlast a webhook request.

```mermaid [Cloudflare outpost build pipeline]
flowchart LR
  Queue["RepoSync"] --> Deployer["Deployer Worker"]
  Deployer --> Loader["Isolate without network or bindings"]
  Deployer --> Node["Private Node Container"]
  Node <-->|Notation 0.36.0| State["State Worker and Durable Objects"]
  Node -->|Git push| Artifacts["Artifacts"]
  Artifacts --> Builds["Workers Builds"]
  Builds -->|Wrangler| Worker["Outpost Worker and application"]
  Node -->|Intent and receipt| Watch["BuildWatch"]
  Watch -->|Signed reports| Router["Router"]
```

## Test on Cloudflare

`pnpm test` runs locally. To see how Factory handles adoption, ambiguous ownership and lost responses, run the focused tests separately.

```sh
node --test packages/cloudflare/lib/deployment.test.ts
node --test packages/cloudflare/lib/cleanup.test.ts
node --test packages/cloudflare/lib/publication.test.ts
```

The live tests in `packages/cloudflare/workers/test/cloudflare.e2e.ts` create billable Cloudflare resources. Use a test account. Set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` in an ignored `.env` file. Give the token edit access to Workers Scripts, Artifacts and Containers. Both optional suites also need Workers KV edit access and a running Docker daemon with Buildx and `linux/amd64` support.

```sh
pnpm test:cloudflare --env-file .env
pnpm test:cloudflare --env-file .env --container
pnpm test:cloudflare --env-file .env --container --builds
```

| Option | What Factory checks |
| --- | --- |
| Always | Deploy an authenticated state Worker, reopen remote Notation state, push reproducible Git commits to Artifacts and refuse to remove a Worker with a different ID. |
| `--container` | Check report signatures and private access. Interrupt deployment before Worker creation. Verify that cleanup preserves a namesake, retries reuse the repo ID and removing the container clears its resources. |
| `--builds` | Adopt a legacy placeholder and verify that its versions, Git head and build history stay unchanged. Interrupt a subsequent push before BuildWatch accepts it, retry, check the signed terminal report and verify that Workers Builds published once. |

For `--builds`, set `CLOUDFLARE_BUILDS_TOKEN` to a [user-owned API token](https://developers.cloudflare.com/workers/ci-cd/builds/api-reference/) with the [deployer permissions](../core/cloudflare.md#interactive-builds-token-prompt). The test checks access before creating resources. If the token has no Workers Builds registration, the test registers it under a unique name and removes that registration during cleanup. It leaves existing registrations alone.

You can pass `--env-file` more than once to keep the user token in a separate file. Omit the option to use exported variables. The tests bind credentials to the temporary private deployer using Worker secrets and use a separate random key for the test gateway.

Each test gets a fresh state store, Artifacts namespace and Worker prefix starting with `fx-e2e-`. The Container tests share an immutable image for the run. The tests verify identities and removal, including the registry tags and digests. They never run `factory infra up` or `factory infra down`. If you interrupt a test, check its diagnostics and the Cloudflare account before removing any leftovers. A prefix alone cannot prove ownership.

## Deployment state

Each hub stage owns a separate state Worker. It uses `RuntimeObject` and `runtimeFetch` from `@notation/durable/cloudflare`, the runtime behind Notation's Cloudflare state service. The hub graph creates the Worker and a vault token. The deployment object pins its URL, target account, namespace and Worker prefix. The hub's own state stays on its configured backend.

The deployment object serializes requests and records the repo before the first attempt. In the Container, `NodeDurableRuntime.open` connects over an authenticated WebSocket. The app name hashes the account, namespace and stage-specific prefix. The stage name hashes the lowercase repo name. Each `runHoldingDeployment` call has a fresh execution ID, a deployment lease and a registry of Factory's three resource classes. The full repo graph lets Notation delete resources for removed containers.

The Worker Loader evaluates repository code in an isolate with no bindings or network. The Worker assembles the build files. Node handles them as data in memory. The resource parameters contain only identities and hashes, since Notation records parameters in the workflow journal. The Node process gets the state URL, state token and Builds user token. Agent credentials, the hub signing keys and repository code execution stay outside that process.

## Adoption and source hashes

The hub keeps its original `cloudflare/outposts/Workers` resource. Before router sync, it asks the running hub to import every repo under `outpost-workers/`, including repos that no longer have source and repos without a deploy log. The deployer also checks for an import before processing an individual repo.

The import graph uses the saved inventory and `outpost-source/<worker>` values. Each resource uses `find` and `read` to record the verified live identity. Adoption rejects creation, updates and deletion. An interrupted import can repeat before the repo is marked managed. Existing watches, namespaces and R2 worktrees remain in place.

An empty KV read can miss an older inventory. If the inventory appears after an interrupted deploy, Factory checks the Worker names and imports the resources before retrying. It keeps any source hash that Notation already recorded. A conflicting inventory stops the deploy.

The Worker and Artifacts repo share the name `<prefix>-<first 12 hex digits of sha256(lowercase(repo) + "/" + container)>`. The application name collapses repeated hyphens. The source hash includes the sorted generated files and sorted executable paths. Only the subsequent deploy compares the desired source to the recorded hash. An absent hash after a failed build allows a new attempt.

## Synthesized Artifacts repository

Using `isomorphic-git` over an in-memory `memfs` volume in `packages/cloudflare/lib/deployment/source-commit.ts`, the deployer pushes a single root commit on the main branch while preserving executable permissions:

| Path in Artifacts repo | Origin |
| :--- | :--- |
| `.factory/*` | Repository outpost files untouched |
| `factory-runtimes/<id>.sh` | Runtime `setup` scripts from bound `accounts` |
| `Dockerfile` | Container `image` or default Debian Dockerfile plus injected `factoryLayers` |
| `wrangler.json` | Worker and container config with `no_bundle`, `max_instances` from `maxInstances`, `regions`, and `sleepAfter` |
| `outpost.js` | Pre-bundled `outpost.gen.ts` hosting `OutpostContainer` |

Repository Dockerfiles only need project toolchains because `factoryLayers` appends the runtime environment in four steps:

- Switches to root and copies `bun` from `oven/bun:1-debian`.
- Installs `git` and CA certificates if missing.
- Executes each runtime setup script from `factory-runtimes/`.
- Drops to the non-root `factory` user with `HOME=/data/home` and exposes port 8080.

## Publication and recovery

The Artifact resource owns the named Git repo. The Worker resource can upload a 503 placeholder once, while the first build is pending. The Build resource links the verified repo and Worker to a Workers Builds trigger for `main`. Only Workers Builds runs `npx wrangler deploy` to publish the live Worker and application.

The private Container reads fresh credentials for each request and runs the deployment in a Node worker thread. After four minutes the server stops the thread before admitting another deployment. The caller retries a busy response with backoff. A timeout can follow a successful write, so the next sync checks what Cloudflare accepted.

Before a force push, Node records its commit, timestamp, nonce, prior head and target in `BuildWatch` through the private `builds.factory` outbound handler. If a response is lost, the next sync checks `refs/heads/main`. It can reproduce an unpushed commit or finish the handoff for a commit already on the server. If a sync supersedes an unpushed change, Factory keeps the previous commit and its build result. An unexpected remote head stops the operation.

The first push precedes trigger creation, so the deployer starts its build explicitly. It records the time and prior build IDs before the request. After a lost response it looks for one new matching build. It stops if it cannot identify one safely. Later pushes start builds automatically.

Preparing a commit can take time. After recording the intent and before pushing, Factory checks the Worker, application, namespace, trigger, Artifacts repo and branch head again. If a recorded identity changes, the push stops. The same intent can resume once the original target is restored.

`BuildWatch` commits the watch, current hash and alarm together. It polls every 30 seconds for up to two hours and signs progress and terminal reports to `/builds`. The watch follows an explicit build UUID or the pushed commit. After a failure or termination it waits two minutes and retries once if the same source is still current. Terminal failure clears only that attempt's hash. A new attempt gets a fresh commit even for identical files.

The router uses a separate `RepoSync` object for each container to write the build log and code host check in order. The router acknowledges the Artifacts commit only after it records the build. If a container finishes while the deployer is still starting another container, the router keeps the result instead of posting `queued` again. An unacknowledged build keeps the original code host commit even if a later sync reads the same files at a newer commit.

`BuildWatch` saves a final result before sending it. If the router is unavailable, the next alarm retries delivery of that result. A reporting outage cannot turn a successful build into a failed build or clear its source hash.

## Cleanup and idle sleep

The deployer records the Artifacts repo ID, the reserved Worker tag before uploading the placeholder, and the trigger UUID before requesting a build. Before the first upload and after any interruption, it verifies the Worker ID and checks that the reservation still has no versions, trigger or application. Removal can delete that reservation by ID without uploading code. If Factory lost the reservation ID, an operator must confirm it first.

Wrangler can publish the Worker before creating its application. Factory records the `OUTPOSTS` namespace and the application ID as each becomes visible. Removal never claims a newly discovered application. It checks the saved IDs, the serving Worker's bindings and the linked trigger before deleting anything.

Before it removes a trigger, Factory checks every page of build history for active publishers. If Cloudflare has accepted a build but hasn't listed it yet, removal waits. Each outstanding watch must match a stopped build by UUID or, for automatic builds, by commit.

The deployment graph must contain the parent records for each resource. A Build stores the Worker tag and Artifacts ID, but if its Worker or Artifact record is missing, Factory stops before deleting anything. Restore the outpost store before trying again.

Before retrying, Factory verifies the serving Worker and its recorded resources again. It records the retry UUID before reporting progress. If Cloudflare rejects the retry, Factory reports the original failure. An unresolved retry blocks new pushes and deletion even after the normal watch timeout. If Cloudflare's history leaves several possible retries, [confirm the correct UUID from the hub](../core/cloudflare.md#recovering-an-interrupted-build).

For a blocked repo removal, `RepoSync` records the error in the deploy log and retries up to 12 times. The wait starts at 30 seconds and doubles up to 15 minutes. Other repos can deploy during that wait. Before removal, the router checks the allow list and skips deletion if the hub can read and serve the repo again.

Removing a container drops its build trigger, application, Worker, Artifacts repo and build records. Removing a repo runs Notation's destroy workflow. Hub teardown drains the index one repo per signed request. A failed destroy keeps the repo indexed. Factory checks that the Artifacts namespace is empty before it releases the state Worker, deployment Container and vault. An untracked repo blocks teardown while those resources are still available for recovery.

At runtime, `OutpostContainer` checks the runner status endpoint inside `onActivityExpired`, preventing idle sleep while active runs remain even after `sleepAfter` elapses.

## Durable Objects and state

The outpost Worker sends each run to the Durable Object named by `instanceName` in `packages/cloudflare/workers/outpost-api.ts`. The name is `worktree:<branch>` or `scratch:<conversation id>`. Each Durable Object has one container instance.

All instances of a container read and write the same saved state. The state store doesn't key state by each instance's own Durable Object ID. It uses one fixed key: the ID of the Durable Object named `outpost`. Before each worktree had its own instance, every run went to that Durable Object, so state saved then is under the same key and stays readable.

When no instance is free, `@cloudflare/containers` retries for 5 minutes and then throws. `OutpostContainer.deliver` treats that error, and Cloudflare's rate-limit error, as a capacity error. It posts `capacityNotice` once, retries every 60 seconds, and gives up after 30 minutes with `capacityFailure`. The runner asks the router for new tokens before the run starts, so the wait doesn't need to fit within the hour that the dispatch tokens last.

`OutpostContainer.run` stores each run under `pending/<run id>` until `deliver` hands it to the runner or gives up. `@cloudflare/containers` runs scheduled calls one at a time, so a second run in the same worktree can wait behind the first. While `deliver` runs, it posts a heartbeat every 60 seconds for every pending run.

`deliver` gives the runner 60 seconds to accept a run. A healthy runner answers at once. If the runner doesn't answer in time, `deliver` posts a failure to the thread and moves on to the next run.

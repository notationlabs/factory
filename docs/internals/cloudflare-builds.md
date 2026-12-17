# Cloudflare outpost builds

The hub deploys a private Worker with a Worker Loader, a `BuildWatch` Durable Object and one `OutpostDeployment` Durable Object that hosts a Node 24 Container. Both webhook changes and hub syncs enter the router's durable `RepoSync` queue. The queue combines pending changes for the same repo. Each alarm reads one repo’s current default branch, so a delayed webhook cannot roll it back. A push during deployment gets another turn.

```mermaid [Cloudflare outpost build pipeline]
flowchart LR
  Queue["RepoSync"] --> Deployer["Deployer Worker"]
  Deployer --> Loader["Isolate without network or bindings"]
  Deployer --> Node["Private Node Container"]
  Node <-->|Notation 0.36.0| State["State Worker and Durable Objects"]
  Node -->|Git push| Artifacts["Artifacts"]
  Artifacts --> Builds["Workers Builds"]
  Builds -->|Request approval| Router["Router"]
  Router -->|Claim commit| Watch["BuildWatch"]
  Builds -->|Wrangler with approved tag| Worker["Outpost Worker and application"]
  Node -->|Intent and receipt| Watch
  Watch -->|Signed reports| Router
```

## Test on Cloudflare

`pnpm test` runs locally. To see how Factory handles adoption, ambiguous ownership and lost responses, run the focused tests separately.

```sh
node --test packages/cloudflare/lib/deployment.test.ts
node --test packages/cloudflare/lib/cleanup.test.ts
node --test packages/cloudflare/lib/publication.test.ts
node --test packages/cloudflare/lib/build-recovery.test.ts
```

The live tests in `packages/cloudflare/workers/test/cloudflare.e2e.ts` create billable Cloudflare resources. Use a test account. Set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` in an ignored `.env` file. Give the token edit access to Workers Scripts, Artifacts and Containers. Both optional suites also need Workers KV edit access and a running Docker daemon with Buildx and `linux/amd64` support.

```sh
pnpm test:cloudflare --env-file .env
pnpm test:cloudflare --env-file .env --container
pnpm test:cloudflare --env-file .env --container --builds
```

| Option | What Factory checks |
| --- | --- |
| Always | Deploy an authenticated state Worker, reopen remote Notation state, recover the marker after a lost repo creation response, verify that a resumed push reuses its commit and a retry creates a fresh one, and refuse to remove a Worker with a different ID. |
| `--container` | Check report signatures and private access. Verify that cleanup recovers an interrupted creation and preserves a namesake. Run signed teardown through the temporary router and verify that it drains the index and releases the cleanup record. |
| `--builds` | Publish a new outpost and compare the serving version with the one Factory authorized. Adopt an old outpost without changing its versions, Git head, trigger or build history. Interrupt a later push, resume it and check for one publication and a signed terminal report. |

For `--builds`, set `CLOUDFLARE_BUILDS_TOKEN` to a [user-owned API token](https://developers.cloudflare.com/workers/ci-cd/builds/api-reference/) with the [deployer permissions](../core/cloudflare.md#interactive-builds-token-prompt). The test checks access before creating resources. If the token has no Workers Builds registration, the test registers it under a unique name and removes that registration during cleanup. It leaves existing registrations alone.

You can pass `--env-file` more than once to keep the user token in a separate file. Omit the option to use exported variables. The tests bind credentials to the temporary private deployer using Worker secrets and use a separate random key for the test gateway.

Each test gets a fresh state store, Artifacts namespace and Worker prefix starting with `fx-e2e-`. The Container tests share an immutable image for the run. The tests verify identities and removal, including the registry tags and digests. They never run `factory infra up` or `factory infra down`. If you interrupt a test, check its diagnostics and the Cloudflare account before removing any leftovers. A prefix alone cannot prove ownership.

## Deployment state

Each hub stage owns a separate state Worker. It uses `RuntimeObject` and `runtimeFetch` from `@notation/durable/cloudflare`, the runtime behind Notation's Cloudflare state service. The hub graph creates the Worker and a vault token. The deployment object pins its URL, target account, namespace and Worker prefix. The hub's own state stays on its configured backend.

When a sync stops midway, each step resumes from the record it owns.

| Owner | What it records | What a retry checks |
| --- | --- | --- |
| `OutpostIndex` in `OutpostDeployment` | Repos, attempted Worker names and the inventory captured during adoption | Resume the import or deployment. Keep the repo in the index until cleanup finishes. |
| Notation in `OutpostState` | Each container's repo, Worker and trigger IDs and their creation marker | Recover a missing ID from its creation marker. Stop if a recorded ID differs from Cloudflare's. |
| `BuildWatch` | Source hash, intended commit, approved build UUID, version tag, application and namespace IDs, deletion status | Compare Git `main` with the intended commit. Keep other builds from publishing and verify bindings before cleanup. |

The deployment object serializes requests. In the Container, `NodeDurableRuntime.open` connects over an authenticated WebSocket. The app name hashes the account, namespace and stage-specific prefix. The stage name hashes the lowercase repo name. Each `runHoldingDeployment` call has a fresh execution ID, a deployment lease and a registry of Factory's three resource classes. The full repo graph lets Notation delete resources for removed containers.

The Worker Loader evaluates repository code in an isolate with no bindings or network. The Worker assembles the build files. Node handles them as data in memory. Notation records resource identities and a creation marker. The Node process receives the state URL, state token, Builds user token and a publish key for each Worker. Agent credentials, the hub signing keys and repository code execution stay outside that process.

## Adoption and source hashes

The hub keeps its original `cloudflare/outposts/Workers` resource. Before router sync, it asks the running hub to import every repo under `outpost-workers/`, including repos that no longer have source and repos without a deploy log. The deployer also checks for an import before processing an individual repo.

Factory waits for any builds started by the old deployer to stop before recording the application and namespace IDs. If a watched build is missing from Cloudflare’s history, adoption waits for confirmation. The import uses the saved inventory and `outpost-source/<worker>` values. Each resource uses `find` and `read` to record its identity. Adoption rejects creation, updates and deletion. An interrupted import can repeat before the repo is marked managed. Existing watches, namespaces and R2 worktrees remain in place.

An empty KV read can miss an older inventory. If the inventory appears after an interrupted deploy, Factory checks the Worker names and imports the resources before retrying. It keeps the source hash already recorded in `BuildWatch`. A conflicting inventory stops the deploy.

The Worker and Artifacts repo share the name `<prefix>-<first 12 hex digits of sha256(lowercase(repo) + "/" + container)>`. The application name collapses repeated hyphens. The source hash includes the sorted generated files and sorted executable paths. Only the subsequent deploy compares the desired source to the recorded hash. An absent hash after a failed build allows a new attempt.

## Synthesized Artifacts repository

The deployer builds a Git tree in memory with `isomorphic-git` and `memfs`. Each changed source becomes a root commit on `main`. Factory adds the publish command after computing the source hash, so the command alone cannot trigger a rebuild on upgrade.

| Path in Artifacts repo | Origin |
| :--- | :--- |
| `.factory/*` | Repository outpost files untouched |
| `factory-runtimes/<id>.sh` | Runtime `setup` scripts from bound `accounts` |
| `Dockerfile` | Container `image` or default Debian Dockerfile plus injected `factoryLayers` |
| `wrangler.json` | Worker and container config with `no_bundle`, `max_instances` from `maxInstances`, `regions`, and `sleepAfter` |
| `factory-deploy.mjs` | Requests permission to publish and starts Wrangler |
| `outpost.js` | Pre-bundled `outpost.gen.ts` hosting `OutpostContainer` |

Repository Dockerfiles only need project toolchains because `factoryLayers` appends the runtime environment in four steps:

- Switches to root and copies `bun` from `oven/bun:1-debian`.
- Installs `git` and CA certificates if missing.
- Executes each runtime setup script from `factory-runtimes/`.
- Drops to the non-root `factory` user with `HOME=/data/home` and exposes port 8080.

## Publication and recovery

Notation records three resources for each container. The Artifact owns the Git repo. The Worker reserves the name and records the Worker ID. The Build uploads a 503 placeholder to that ID, pushes the first source and connects the trigger. Only Workers Builds publishes the live Worker and image.

The three resources share a random marker. Factory puts it in the Artifacts description, the reserved Worker's tags and the trigger command. If a create response is lost, Notation can use `find` to read the marker and recover the ID. Once Notation has an ID, a different ID stops both sync and cleanup. Removing an empty reservation never uploads a placeholder.

The private Container takes one request at a time. Each runs in a Node worker thread with fresh credentials. After four minutes the server stops the thread before accepting another request. The caller retries a busy response with backoff.

### Handing a commit to Workers Builds

1. Before a push, Node records the commit, original code host ref, source hash, previous Git head and target in `BuildWatch`. The Container reaches it through the private `builds.factory` handler. Node checks the target again and Git checks the previous head during the push.
2. If the reply disappears, Factory checks `main`. It can reproduce the unpushed commit or resume the handoff for the commit already there. A different head stops the operation.
3. `BuildWatch` saves the watch, source hash and alarm together. The first push precedes trigger creation, so Factory explicitly starts that build once. Later pushes start builds automatically. For an adopted outpost, Factory changes the idle trigger's command in place only when a sync needs to publish. It checks the command and trigger ID before pushing.
4. The deploy command sends `WORKERS_CI_COMMIT_SHA` and `WORKERS_CI_BUILD_UUID` to the router. `BuildWatch` gives the first caller for the active commit a version tag. A repeated request from the same UUID gets the same tag while that build is active. Other jobs exit before Wrangler runs.
5. Wrangler deploys with `--tag`. Factory checks the serving version's tag, Worker bindings and namespace before recording a new application or namespace ID. An image failure can leave a namespace without an application. A later build can reuse that namespace.

### Reports and retries

`BuildWatch` sends all build checks. Its first alarm runs as soon as it accepts a commit. It reports a queued check if the job is still waiting, then polls every 30 seconds. It signs each report for the original code host ref. It saves the final result before delivery and retries up to eight times with increasing delays. If delivery still fails, it logs the error and stops polling. A superseded job can close the check on its own ref without overwriting the latest build in the deploy log.

The router reports invalid configuration, ownership conflicts and invalid or forbidden writes immediately. Factory retries reads and writes when a new resource returns 404. When a request fails, `RepoSync` records the error and commit in the deploy log. It retries temporary failures before posting a failed status to the code host. After success, the router uses the evaluated config to prune builds for removed containers. A stopped build with conflicting ownership reports failure and leaves cleanup blocked.

After a rejected start, failure or termination, the watch waits two minutes and asks the same deployment Container for one retry. If no job claimed a commit within ten minutes, the watch closes it before scheduling that retry. A late job cannot publish a closed commit. An approved job keeps permission until Cloudflare lists that UUID as stopped, even if it disappears from history.

The watch makes up to three attempts to hand off the retry before reporting failure. The deployer checks that the original source is still current. It pushes a new commit with the same Git tree without checking out repository code. A newer source cancels the retry. A final failure clears only the failing attempt's source hash.

## Cleanup and idle sleep

Factory checks the complete graph, recorded IDs, live bindings and every page of build history before deletion. The watch serializes publication and removal. If removal wins, the build cannot claim the commit. If publication wins, removal waits for that UUID to stop.

Factory deletes the trigger, rechecks activity and removes the application and Worker by ID. Artifacts deletes repos by name, so Factory verifies the repo ID immediately before deletion. Give Factory exclusive write access to the stage namespace.

For a blocked repo removal, `RepoSync` records the error in the deploy log and retries up to 12 times. The wait starts at 30 seconds and doubles up to 15 minutes. Other repos can deploy during that wait. Before removal, the router checks the allow list and skips deletion if the hub can read and serve the repo again.

Removing a container drops its build trigger, application, Worker, Artifacts repo and build records. Removing a repo runs Notation's destroy workflow. Hub teardown drains the index one repo per signed request. A failed destroy keeps the repo indexed. Factory checks that the Artifacts namespace is empty before it releases the state Worker, deployment Container and vault. The final check waits up to eight seconds for deleted repos to disappear from the listing. A repo that remains blocks teardown while those resources are still available for recovery.

At runtime, `OutpostContainer` checks the runner status endpoint inside `onActivityExpired`, preventing idle sleep while active runs remain even after `sleepAfter` elapses.

## Durable Objects and state

The outpost Worker sends each run to the Durable Object named by `instanceName` in `packages/cloudflare/workers/outpost-api.ts`. The name is `worktree:<branch>` or `scratch:<conversation id>`. Each Durable Object has one container instance.

All instances of a container read and write the same saved state. The state store doesn't key state by each instance's own Durable Object ID. It uses one fixed key: the ID of the Durable Object named `outpost`. Before each worktree had its own instance, every run went to that Durable Object, so state saved then is under the same key and stays readable.

When no instance is free, `@cloudflare/containers` retries for 5 minutes and then throws. `OutpostContainer.deliver` treats that error, and Cloudflare's rate-limit error, as a capacity error. It posts `capacityNotice` once, retries every 60 seconds, and gives up after 30 minutes with `capacityFailure`. The runner asks the router for new tokens before the run starts, so the wait doesn't need to fit within the hour that the dispatch tokens last.

`OutpostContainer.run` stores each run under `pending/<run id>` until `deliver` hands it to the runner or gives up. `@cloudflare/containers` runs scheduled calls one at a time, so a second run in the same worktree can wait behind the first. While `deliver` runs, it posts a heartbeat every 60 seconds for every pending run.

`deliver` gives the runner 60 seconds to accept a run. A healthy runner answers at once. If the runner doesn't answer in time, `deliver` posts a failure to the thread and moves on to the next run.

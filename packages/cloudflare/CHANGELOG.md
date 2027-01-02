# @notation/factory-cloudflare

## 0.28.0

### Minor Changes

- cd1a630: - `runTimeout` has no maximum. It was 12 hours. Upgrade the hub before an outpost sets a longer one. A run's tickets now last 24 hours longer than its `runTimeout`.
  - `Container` takes `idleTimeout`, the longest that an agent, or a command of a job, may go without any output. It defaults to `"2h"`. Set it longer than the longest command.
  - A `Job` with `durable` takes `timeout`, how long the job may work. It still defaults to 24 hours, and has no maximum.
  - When a job's agent reaches `runTimeout` or `idleTimeout`, the next try goes on with its work. Before, it started again without it.

### Patch Changes

- Updated dependencies [cd1a630]
  - @notation/factory@0.28.0

## 0.27.0

### Minor Changes

- a293496: A container's image is built again only when something that the build uses has changed, such as its Dockerfile or a file that the Dockerfile copies. Before, every change in `.factory/` built all images again, even an edit to a prompt. If you relied on that to get newer versions of the runtimes' CLIs, edit a comment in the Dockerfile instead.

  A new image no longer interrupts a run in an instance that started less than 13 hours ago. The run finishes on the image that it started with.

  Every outpost's images are built again once when you deploy the hub with this version.

### Patch Changes

- @notation/factory@0.27.0

## 0.26.1

### Patch Changes

- a516b81: Publish from GitHub Actions, with a provenance statement that links the package to its source commit.
- Updated dependencies [a516b81]
  - @notation/factory@0.26.1

## 0.26.0

### Minor Changes

- 5c7a877: The steps of a job with `durable` no longer take `step` and a key. Each function describes a step, and the workflow passes the description to `step.call`. Only `lock` still takes them:

  ```diff
  -const pull = yield* github.publish(step, "publish", change);
  +const pull = yield* step.call("publish", github.publish(change));
  ```

  The steps `edit`, `review` and `run` can name the container that they run in, such as `container: { id: "browser" }`. Without it, they use the job's `container`.

  Change the workflows of your outposts when you deploy the hub with this version, because the hub brings its own version of these functions.

### Patch Changes

- Updated dependencies [5c7a877]
  - @notation/factory@0.26.0

## 0.25.0

### Minor Changes

- 5c5f8a8: A job can run its workflow on `@notation/durable`: pass it as `durable` instead of `run`. Its steps come from `@notation/factory/steps` and `@notation/factory-github/steps`. They can run at the same time with `step.all`, and a job can update its pull request without an agent when the default branch has moved. `stop` takes the events that end a job. Jobs with `run` work as before. Deploy the hub before you use `durable` in an outpost.

### Patch Changes

- 5c5f8a8: - The container of a job's step stops when its run has ended. Before, it kept its place under `maxInstances` until it fell asleep.
  - A run waits for a free container after Cloudflare's other message for this limit too: "Maximum number of running container instances exceeded".
  - Outposts get a new `sleepAfter`, `maxInstances`, `regions` and `authorizedKeys` with the deploy of the hub. Before, the deploy could still use the old values.
- Updated dependencies [5c5f8a8]
- Updated dependencies [5c5f8a8]
  - @notation/factory@0.25.0

## 0.24.0

### Minor Changes

- 1f168f3: A container instance can only use the saved state that its own runs need: the worktree and `/tmp` of its own branch or conversation, and the sessions of the agents that ran in it, in the conversations that they ran for. The step of a job can't use the sessions and worktrees that triggers saved. Before, all instances of a container shared this state.

  Saved state stays where it is, and later messages in a thread resume their session as before. Upgrade the hub and redeploy the outposts to use this behaviour.

  Runs that are in progress during the upgrade continue to save their work. End any sessions that are open with `factory container resume` before you upgrade. Resume a session only after its instance has slept, since an instance that was awake during the upgrade may not save it. If you upgrade from a version before 0.13, also wait for runs to finish.

### Patch Changes

- @notation/factory@0.24.0

## 0.23.0

### Minor Changes

- b6fadf2: The steps of a job can run in different containers. `edit`, `review` and `exec` accept a `container`, and a step without one runs in the job's `container` as before. A command can use a container without runtimes. The nodes of `reviewedPullRequest` accept `container`, and `checkContainer` for their check.

  Upgrade the hub before an outpost uses these. An older hub ignores `container` on a step, and runs the step in the job's container. The job queue can run the old version for some minutes after the upgrade, so wait for a few minutes before you push the change to the outpost.

- 6dfbc81: Jobs wait when Claude Code or Codex reports an account usage limit. The issue shows when Factory will try again. The interrupted agent resumes with its session and checkout. Upgrade the hub and redeploy the outposts to use this behaviour.

### Patch Changes

- Updated dependencies [b6fadf2]
- Updated dependencies [6dfbc81]
  - @notation/factory@0.23.0

## 0.22.1

### Patch Changes

- @notation/factory@0.22.1

## 0.22.0

### Patch Changes

- @notation/factory@0.22.0

## 0.21.0

### Minor Changes

- fee7eac: This version fixes the deploys of outposts. With 0.19, a deploy that changes an outpost fails with `Invalid redirect value`.

  Factory uses Notation 0.42 and Durable 0.14. Update the `@notation/*` packages in your hub to 0.42.0 with it, then run `notation state deploy` for the state store of your outposts before `factory infra up`.

  **If your hub runs Factory 0.18 or earlier, upgrade it to 0.19 first**, and let every outpost deploy once. This version can't open the state of an outpost that Factory 0.18 or earlier deployed last. A deploy with 0.19 that changes nothing, or that fails with the error above, is enough. If you skipped 0.19, the state stays as it was, and you can go on after you upgrade to 0.19.

### Patch Changes

- Updated dependencies [fee7eac]
  - @notation/factory@0.21.0

## 0.20.0

### Patch Changes

- @notation/factory@0.20.0

## 0.19.0

### Minor Changes

- 3b61ace: Factory uses Notation 0.41 and Durable 0.13. Update the `@notation/*` packages in your hub to 0.41.0 with it, then run `notation state deploy` for the state store of your outposts before `factory infra up`.

  The first deploy renames the resource IDs in the state of the hub and of each outpost. After that, an earlier version of Factory or Notation can't deploy them. If the hub keeps its state in `.notation/workflows.db`, make a copy of the file first.

  `factory infra up` asks before it deletes data, such as the containers of all outposts. An outpost's own deploy still deletes the containers that you remove from its config without asking.

### Patch Changes

- Updated dependencies [3b61ace]
  - @notation/factory@0.19.0

## 0.18.0

### Minor Changes

- 6422f0d: A job's workflow can create issues in another repository, as the hub's GitHub App, with the new step `createIssue`. The hub's `github.CodeHost` and the `Job` must both name the repository in `issueRepos`. The hub removes mentions, references and HTML from the text.

  `edit` and `review` accept `notes`, which asks the agent for a text apart from its summary. `reviewedPullRequest` accepts `followUp`, which creates an issue from the builder's notes after the merge.

  Upgrade the hub before an outpost uses these.

### Patch Changes

- Updated dependencies [6422f0d]
  - @notation/factory@0.18.0

## 0.17.0

### Patch Changes

- Updated dependencies [c3526d3]
  - @notation/factory@0.17.0

## 0.16.0

### Minor Changes

- 169eff1: You can pause and resume jobs. `factory jobs pause` and `factory jobs resume` apply to an issue or to a whole repository, and need the new permission `jobs:pause` in one of the hub's roles. `Job` also takes `pause` and `resume`, which are selectors for the events that do the same, such as a label. A running agent finishes and its result is saved, and no other step starts until the job is resumed.

  Issue selectors support the action `unlabeled`.

  Finish the upgrade of the hub before you pause a job, or use `pause` or `resume` in an outpost. Don't go back to an older hub while jobs are paused, since it would continue them.

### Patch Changes

- Updated dependencies [169eff1]
  - @notation/factory@0.16.0

## 0.15.0

### Minor Changes

- 77b61f2: A job's workflow is a function that you write. `new Job(id, { run })` calls it for a labelled issue, and it mixes agents with commands and your own code. The hub saves each step, so a job continues after a restart. A merge needs approvals of the exact commit.

  The process that jobs had until now is `reviewedPullRequest` from `@notation/factory/workflows`. The options `workflow` and `requiredChecks` still work and are deprecated.

  Jobs that are queued or running when you upgrade the hub continue after it. Their next agents wait until the outpost's container has been built again. Don't go back to an older hub while jobs are queued or running, since it can't read them.

### Patch Changes

- Updated dependencies [77b61f2]
- Updated dependencies [5005632]
  - @notation/factory@0.15.0

## 0.14.1

### Patch Changes

- 4b2b7c7: Factory retries the same Docker push when Cloudflare's registry takes too long to acknowledge an upload. Docker can reuse layers the registry already stored.
- Updated dependencies [8af61f3]
  - @notation/factory@0.14.1

## 0.14.0

### Minor Changes

- b6ad6d9: Run unattended jobs from labelled GitHub issues. The hub queues work, collects reviews and test results, requests repairs and merges the approved commit. Job nodes receive only the outpost secrets they request.

### Patch Changes

- 10dbf0c: The deployer deletes a container's old images from Cloudflare's registry after each build. It keeps the three newest and the one that's running. Before, every build's image stayed, until the account's image storage was full and builds failed.
- Updated dependencies [b6ad6d9]
  - @notation/factory@0.14.0

## 0.13.2

### Patch Changes

- 295e5f5: Factory uses Notation 0.39.1. Update the hub's `@notation/*` packages to 0.39.1, and any `overrides` that pin them. `factory infra up --dry-run` no longer crashes when a Worker's code is about to change. If the hub keeps its state in a store that's older than Notation 0.38, `factory infra up` and `factory infra down` stop and say to run `notation state deploy`. Before, they never finished.
- Updated dependencies [295e5f5]
  - @notation/factory@0.13.2

## 0.13.1

### Patch Changes

- b59d263: A run that waits for an image with its runtime stops waiting if the image's build failed or was cancelled, and its reply links to the build's log. Before, it waited 30 minutes for an image that couldn't arrive.
  - @notation/factory@0.13.1

## 0.13.0

### Minor Changes

- 5fd8a2a: The packages are published as JavaScript with type declarations, so Node can import them without Bun. The `factory` CLI runs on Node 22.18 or later, and `factory infra` runs the `notation` command that the hub installs. `@notation/factory-cloudflare` no longer contains its tests' local files.
- e64d8b9: The hub checks an outpost's config before it stores it. A deploy fails if a policy can't get a token, because the App isn't installed on the repo, is suspended, or lacks a permission. The outpost stays as it was. A trigger that can never run gives a warning. `factory repo install` refuses an App that lacks events or permissions that the outpost needs. If a deploy fails for a reason that you can fix on GitHub, it opens the page and waits for the hub to deploy again. The hub deploys an installation's repos again when its new permissions are accepted.
- b6e5620: `factory infra down` lists what it deletes and what it leaves in place, and asks you to type `yes` before it destroys the hub. `--dry-run` only prints the lists. `--yes` skips the question, and is needed when there's no terminal. It also opens the page where you delete the hub's Cloudflare builds token.
- e418e0d: Services know which conversation a request came from. Each request that a run sends to a hub service has `x-factory-conversation`, such as `github:acme/api#42`, which the container can't set. With `events: true`, a service also gets a signed request when an issue or pull request closes, which it reads with `readServiceEvent`.

  GitHub Apps now subscribe to the `pull_request` event. The next `factory infra up` opens the settings page of an existing App, where you tick **Pull request**.

- 85460b6: A hub mints tokens for custom policies. `new TokenProvider("npm", { router, module, allowedRepos })` runs a module that mints the tokens of each `new Policy(id, { provider: "npm" })`. The runner writes them to `/data/tokens/<policy>` and refreshes them during the run. A policy whose provider the hub doesn't have, or that doesn't allow the repo, now fails the deploy and its runs. Before, the policy got no token.

### Patch Changes

- Updated dependencies [dc1abaf]
- Updated dependencies [7b310c0]
- Updated dependencies [5fd8a2a]
- Updated dependencies [e64d8b9]
- Updated dependencies [5c20475]
- Updated dependencies [bd1bd8f]
- Updated dependencies [fb4ede8]
- Updated dependencies [dc1abaf]
- Updated dependencies [e418e0d]
- Updated dependencies [85460b6]
- Updated dependencies [85460b6]
  - @notation/factory@0.13.0

## 0.12.0

### Minor Changes

- eeefdce: Factory uses Notation 0.38, which needs a state store of the same version. Update the hub's `@notation/*` packages to 0.38.0 and run `notation state deploy` before `factory infra up`. With an older store, deploys never finish.

  An outpost deploy that Notation stops, because it can't resume it safely, now fails with an error.

### Patch Changes

- Updated dependencies [eeefdce]
  - @notation/factory@0.12.0

## 0.11.3

### Patch Changes

- Updated dependencies [b081a8f]
  - @notation/factory@0.11.3

## 0.11.2

### Patch Changes

- @notation/factory@0.11.2

## 0.11.1

### Patch Changes

- 40c48ad: Wait for the running container image to include the agent's runtime during Cloudflare rollouts. Fail the build if any runtime installer fails.
- Updated dependencies [40c48ad]
  - @notation/factory@0.11.1

## 0.11.0

### Minor Changes

- db1ef64: Run Codex with a vault-backed ChatGPT login and resume sessions across containers. Runtime plugins can now specify how to find transcripts and save refreshed credentials. The Cloudflare hub coordinates access to each login so concurrent sessions cannot overwrite each other's refreshes.

### Patch Changes

- Updated dependencies [db1ef64]
  - @notation/factory@0.11.0

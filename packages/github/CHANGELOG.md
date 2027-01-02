# @notation/factory-github

## 0.28.0

### Patch Changes

- Updated dependencies [cd1a630]
  - @notation/factory@0.28.0

## 0.27.0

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

- Updated dependencies [5c5f8a8]
- Updated dependencies [5c5f8a8]
  - @notation/factory@0.25.0

## 0.24.0

### Patch Changes

- @notation/factory@0.24.0

## 0.23.0

### Minor Changes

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

- 8af61f3: Factory requests pull request permission when it posts job reviews. GitHub rejected these comments when Factory requested only issue permission.
- Updated dependencies [8af61f3]
  - @notation/factory@0.14.1

## 0.14.0

### Minor Changes

- b6ad6d9: Run unattended jobs from labelled GitHub issues. The hub queues work, collects reviews and test results, requests repairs and merges the approved commit. Job nodes receive only the outpost secrets they request.

### Patch Changes

- Updated dependencies [b6ad6d9]
  - @notation/factory@0.14.0

## 0.13.2

### Patch Changes

- 295e5f5: Factory uses Notation 0.39.1. Update the hub's `@notation/*` packages to 0.39.1, and any `overrides` that pin them. `factory infra up --dry-run` no longer crashes when a Worker's code is about to change. If the hub keeps its state in a store that's older than Notation 0.38, `factory infra up` and `factory infra down` stop and say to run `notation state deploy`. Before, they never finished.
- Updated dependencies [295e5f5]
  - @notation/factory@0.13.2

## 0.13.1

### Patch Changes

- @notation/factory@0.13.1

## 0.13.0

### Minor Changes

- fc0472a: A hub can use a GitHub App that it didn't create. Set `app` on `github.Connection` to the App's slug. The first `factory infra up` opens a local page that takes a private key and a client secret, which you generate on the App's settings page. So a hub that you recreate can keep its App and the App's installations.
- 7b310c0: A comment that starts with `/compact [focus]`, on its own or after the agent's mention, compacts the agent's session, and the reply gives the session's size before and after. Claude Code, Codex and Droid support it. Codex ignores the focus. A runtime supports it with `compact` in its runner module.
- 5fd8a2a: The packages are published as JavaScript with type declarations, so Node can import them without Bun. The `factory` CLI runs on Node 22.18 or later, and `factory infra` runs the `notation` command that the hub installs. `@notation/factory-cloudflare` no longer contains its tests' local files.
- e64d8b9: The hub checks an outpost's config before it stores it. A deploy fails if a policy can't get a token, because the App isn't installed on the repo, is suspended, or lacks a permission. The outpost stays as it was. A trigger that can never run gives a warning. `factory repo install` refuses an App that lacks events or permissions that the outpost needs. If a deploy fails for a reason that you can fix on GitHub, it opens the page and waits for the hub to deploy again. The hub deploys an installation's repos again when its new permissions are accepted.
- bd1bd8f: A comment that starts with `/new`, on its own or after the agent's mention, starts a new session. The new session gets the whole thread, and later comments resume it.
- e418e0d: Services know which conversation a request came from. Each request that a run sends to a hub service has `x-factory-conversation`, such as `github:acme/api#42`, which the container can't set. With `events: true`, a service also gets a signed request when an issue or pull request closes, which it reads with `readServiceEvent`.

  GitHub Apps now subscribe to the `pull_request` event. The next `factory infra up` opens the settings page of an existing App, where you tick **Pull request**.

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

### Patch Changes

- eeefdce: Factory uses Notation 0.38, which needs a state store of the same version. Update the hub's `@notation/*` packages to 0.38.0 and run `notation state deploy` before `factory infra up`. With an older store, deploys never finish.

  An outpost deploy that Notation stops, because it can't resume it safely, now fails with an error.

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

- Updated dependencies [40c48ad]
  - @notation/factory@0.11.1

## 0.11.0

### Patch Changes

- Updated dependencies [db1ef64]
  - @notation/factory@0.11.0

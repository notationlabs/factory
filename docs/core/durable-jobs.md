# Jobs on Durable

A `Job` can have its workflow run on [`@notation/durable`](https://github.com/notationlabs/durable). Pass the workflow as `durable` instead of `run`. Each job of your outpost chooses for itself, so you can move one job and leave the others as they are.

This engine is new. It will replace the one in [Unattended jobs](./jobs.md), which explains the events, the agents, the secrets and the accounts. This page has the differences.

## Write a workflow

Put the workflow in a file of its own. This one lets four jobs build at once. The checks, the tests and the review of a change run at the same time, and jobs take turns only to merge:

```ts [.factory/workflow.ts]
import { workflow } from "@notation/durable";
import { edit, lock, review, run } from "@notation/factory/steps";
import * as github from "@notation/factory-github/steps";

export default workflow<any, string>(async function* (step) {
  const pull = yield* lock(step, "build", { name: "build", limit: 4 }, async function* () {
    const main = yield* step.call("main", github.base());
    const change = yield* step.call("edit", edit({ id: "builder" }, { at: main }));
    return yield* step.call("publish", github.publish(change));
  });

  const [checks, tests, opinion] = yield* step.all("verify", [
    step.call("checks", github.checks(pull, ["ci"])),
    step.call("tests", run("npm test", { at: pull })),
    step.call("review", review({ id: "reviewer" }, { at: pull })),
  ]);

  const merged = yield* lock(step, "merge", { name: "merge" }, () =>
    step.call("merge", github.merge(pull, [checks, tests, opinion])));
  if (!merged) throw new Error("The default branch has moved.");
  return `It merged #${pull.number}.`;
});
```

```ts [.factory/infra.ts]
import workflow from "./workflow.ts";

new Job("feature", {
  event: issues.issue({ labels: ["feature"], from: maintainer }),
  stop: issues.issue({ actions: ["labeled"], labels: ["stop"], from: maintainer }),
  container: dev,
  durable: workflow,
});
```

Functions such as `edit` and `github.publish` only describe a step. [`step.call`](https://github.com/notationlabs/durable/blob/main/docs/core/child-workflows.md) starts it, waits for it and returns its result. The key must be unique in the workflow, so add the round to it in a loop, such as `edit:${round}`. [A longer workflow](https://github.com/notationlabs/factory/blob/main/e2e/jobs/workflow.ts) also repairs a change that failed, and updates a pull request when the default branch has moved.

## Steps

Pass these descriptions to `step.call(key, …)`. They come from `@notation/factory/steps`:

| Step | What it does |
| :--- | :--- |
| `edit(agent, { at, base, context, notes })` | Runs an agent that changes the code. With `base`, it first merges that commit |
| `review(agent, { at, verdicts, context, notes })` | Runs an agent that evaluates a commit |
| `run(command, { at, env })` | Runs a shell command in a clean checkout |

These come from `@notation/factory-github/steps`:

| Step | What it does |
| :--- | :--- |
| `base()` | Reads the latest commit of the default branch |
| `publish(change, { title, body })` | Opens a pull request with the change, or updates the one that it started from |
| `checks(pull, names)` | Waits up to two hours for GitHub Actions checks |
| `update(pull, base)` | Merges a commit of the default branch into the pull request, without an agent. Its `status` is `merged` or `conflict` |
| `merge(pull, approvals)` | Merges the pull request's exact commit. Returns `false` if the default branch has moved |
| `createIssue({ repo, title, body, pull })` | [Creates an issue in another repository](./jobs.md#steps-create-issues-in-another-repository) |
| `comment(text, { on })` | Comments on the issue, or on a pull request of the job |

`update` saves time when other jobs merge first. An approval of the commit before the `update` still counts, because the merge had no conflict. But the two changes can still break each other, so `merge` also needs `checks` that passed on the new commit.

If a step fails, `step.call` throws an error, and its `cause` is the original error. An error that the workflow doesn't catch stops the job, and the comment on the issue has the original message.

A workflow can also use Durable's own steps, such as `step.delay`.

### Take turns with other jobs

`lock(step, key, { name, limit }, task)` runs `task` when no more than `limit` jobs have the lock `name`. The default limit is 1. It takes `step` itself, because `task` has steps of its own.

### Choose a container for a step

`edit`, `review` and `run` start in the job's `container`, unless they name another container of the outpost. Name it by its ID, as you do with an agent:

```ts
step.call("tests", run("npm run test:live", { at: pull, container: { id: "browser" } }))
```

An agent needs a container with its runtime. The deploy of the outpost can't check this, because it doesn't run the workflow. If the container doesn't exist or doesn't have the runtime, the step throws before an instance starts. Otherwise, the [rules for containers of steps](./jobs.md#steps-choose-a-container-for-a-step) are the same.

## Stop a job

`stop` takes the events that end a job. In the example, someone adds the label `stop` to the issue. It works whatever the workflow is doing:

- The job's locks go to the jobs behind it.
- Its agents and commands have to stop, and their work isn't used.
- The hub closes the job's pull request, unless it was merged or someone else pushed to it. Reopen it to go on with the change by hand.

The same happens when a workflow throws, when it asks for more than 500 steps, and when a job has worked for longer than its `timeout`. This defaults to `"24h"`, and you can set any other limit, such as `timeout: "100h"`. Pauses don't count towards this limit. Neither do waits for an account's usage limit, or the wait for a lock while the job has no other lock.

An agent that reaches its container's [`runTimeout` or `idleTimeout`](./containers.md#declaring-a-container) doesn't end the job. Factory saves its work and session, and starts it again in a new container, where it goes on. It does this up to three times for each step. Runs that failed for other reasons count towards the three too.

A stop applies to the jobs on the issue that have the same name as the job with the selector.

## Isolation

The hub doesn't run the workflow's code itself. Each job has its own Durable Object, and each part of the workflow runs in a new isolate without network access. The code can only ask the hub for the steps on this page. The hub checks each request against its own records, so a workflow can't make up an approval or use another job's pull request. Before each step that needs GitHub or a container, the hub also checks that it still serves the repository, and that the outpost's current config still has the job and grants the step's secrets.

## What is missing

- There is no [included workflow](./jobs.md#use-the-included-workflow).
- A paused job always continues with the config that it started with.
- `factory jobs pause` doesn't list the agents and commands that are still running.
- Before you move a job from `run` to `durable`, let its jobs finish. The engines don't know each other's jobs, so a label could start a second job on an issue.
- Jobs with `durable` and jobs with `run` don't share locks. If a repository has both, they can merge at the same time, and then one of them has to update its pull request. Move all jobs that use the same lock together.

# Unattended jobs

Use a `Job` to take a labelled GitHub issue through implementation, review, testing and sign-off. The hub opens the pull request, merges the approved commit and posts the outcome on the issue. If the job stops, the comment explains why.

## Declare a job

Use the GitHub connection that the hub uses as its code host. Give each agent a prompt in the default branch's `.factory/` directory. In this example, the repository runs a GitHub Actions check called `integration-tests` on pull requests.

```ts [.factory/infra.ts]
import { Container, Job } from "@notation/factory";
import * as claude from "@notation/factory-claude";
import * as github from "@notation/factory-github";

const issues = github.Connection.get("gh").channel({ id: "issues" });
const dev = new Container("dev", { runtimes: [claude.runtime] });
const agent = (id: string) => new claude.Agent(id, {
  model: "claude-opus-5-5",
  systemPrompt: `./prompts/${id}.md`,
});
const builder = agent("builder");
const reviewer = agent("reviewer");
const tester = agent("tester");
const lead = agent("lead");

new Job("feature", {
  event: issues.issue({ labels: ["build"], from: github.collaborators() }),
  container: dev,
  requiredChecks: ["integration-tests"],
  workflow: (node) => {
    const implement = node("implement", { agent: builder });
    const review = node("review", [implement], { agent: reviewer });
    const test = node("test", [implement], {
      agent: tester,
      check: 'node "$FACTORY_BASE_DIR/.factory/check.mjs"',
      secrets: ["TEST_API_TOKEN"],
    });
    return node("sign-off", [review, test], { agent: lead });
  },
});
```

Open an issue with the `build` label or add it later. Factory checks the issue author against `from`. When someone adds a label, they must also match `from`. With multiple labels, the issue must have all of them and the added label must be among them. To listen only for added labels, set `actions: ["labeled"]`.

Declare another job with a different name and label for another workflow. By default the hub finishes a job before it starts the next one in the same repository. Ordinary triggers still run independently.

If a job stops, fix the cause and reapply the label. For jobs that listen for `labeled`, this starts a fresh job with the current issue text and workflow. If the previous job opened a pull request, Factory leaves it as it is and uses a separate branch for the new job. Replaying a webhook cannot start another job. The hub also ignores labels while the same job is queued or running on the issue, and after it merges.

The hub saves the workflow, agent settings and startup file mappings when it queues a job. Edits apply to new jobs. The runner reads the files themselves from the base commit for the current round. Removing the job, its container or access to required secrets stops the job.

## Build several issues at once

Set `maxParallel` to let several issues be in progress at the same time, from 1 to 10. Their builders run in parallel. Reviews, tests and merges still happen one job at a time.

```ts
new Job("feature", {
  // …
  maxParallel: 3,
});
```

1. The hub starts jobs in the order of their issues, up to the limit. Jobs that are being reviewed or waiting for their turn count towards it. Each builder starts from the default branch as it is at that moment.
2. When a builder finishes, the hub opens the pull request. The job then waits for its turn.
3. If the default branch moved while the job was building or waiting, Factory updates the pull request first. It starts the builder agent again in a checkout with the new default branch merged in. The agent resolves any conflicts and commits, and Factory publishes the result.
4. The job is reviewed, tested, repaired if necessary, and merged. The next job's turn starts when this one merges or stops.

Factory does all of this for you. Your workflow and prompts don't need a step for it.

This saves time when the builds take longer than the reviews. If the issues change the same files, the builders spend more time on resolving conflicts.

The limit applies to all jobs in the repository. If they set different limits, the hub uses the lowest limit among the running jobs and the next one. A job without `maxParallel` never builds alongside another. Changes to `maxParallel` also apply to jobs that are already queued.

Every running agent needs an instance of the job's container. An agent waits if [`maxInstances`](./containers.md) are in use. Codex agents that share an account also [wait for each other](../reference/codex.md). Builders can run your tests at the same time, so give anything that they create outside the container a unique name.

## Review and repair

Declare dependencies before the nodes that need them. Start with a builder and return the final sign-off node. Every node must contribute to sign-off, directly or through its dependants.

The builder commits locally. The hub publishes those files on a branch and opens a pull request. Review and test agents can now run in parallel. Each gets a fresh checkout of the same commit, the issue as it arrived, and completed results. Agents get their instructions and startup files from the base commit. They get no container policy tokens and cannot use the hub's GitHub credentials to push.

Factory asks agents for a JSON reply such as `{"verdict":"fix","summary":"The parser drops empty lines."}`. Give each agent the criteria for its decision in its prompt. The hub keeps up to 16,000 characters of each summary and marks any cut.

The hub includes the builder's summary in the pull request description. At the end of each round it posts the commit, verdicts, summaries, test names and results, and any GitHub Actions results it checked. Keep credentials and private data out of summaries and test names.

| Verdict | What the hub does |
| --- | --- |
| `approved` | Starts dependants once all their dependencies approve. |
| `fix` | Collects findings from the running agents and asks the builder to repair the existing pull request. |
| `blocked` | Stops and reports the reason on the issue. |

If the agent omits a verdict or the builder leaves uncommitted changes or exceeds the size limit, the runner asks the agent to correct the problem in the same checkout. It allows two corrections within the original time limit. It runs the check only once for that attempt.

After a repair, the hub requires fresh reviews, checks and sign-off on the new commit. It allows up to three rounds of repairs. If a container disappears, the hub retries the interrupted node up to three times. Completed siblings keep their results for that commit. Make external operations safe to repeat if a container stops before reporting success.

## Require evidence from tests

Set `check` on a node after the builder. Before starting that agent, the runner executes the command with `sh -c` in a separate checkout of the candidate commit. The agent gets a clean checkout even if the check generates files. `FACTORY_BASE_SHA` is the base commit and `FACTORY_BASE_DIR` is a separate checkout of it. Use the latter for the script that decides which tests to run.

Print a nonempty JSON array on standard output. Send other output to standard error. Include the name of each test and its status, including skipped tests.

```json
[
  { "name": "create a record", "status": "passed" },
  { "name": "delete a record", "status": "skipped" }
]
```

A skipped or failed test requests a repair even if the agent approves. The same applies if the command times out, exits unsuccessfully, or returns invalid or empty evidence. The runner accepts up to 64,000 characters of JSON. The sign-off agent sees the named test results and the passing GitHub Actions checks.

Use `secrets` to request [outpost secrets](./secrets.md#outpost-secrets) by environment variable name. A missing or empty required secret prevents the run from starting. The check and its agent can read the requested credentials. Grant only the access they need. Code in the checkout can use these credentials too.

## Merge requirements

If you set `requiredChecks`, the hub waits up to two hours for the named GitHub Actions checks on the candidate commit. A failed, skipped or cancelled check requires repairs. The hub checks again after sign-off.

The pull request must still be open, ready for review and on the expected branch and commit. If the default branch advances, the builder integrates the new base and the agents check the result again. The hub allows ten such updates per job, separate from the three repairs. If someone changes the pull request head outside Factory, the job stops.

The GitHub App must be able to fast-forward the default branch. Factory advances it directly to the approved SHA without a force push. GitHub calls this an [indirect merge](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/incorporating-changes-from-a-pull-request/about-pull-request-merges#indirect-merges). Review your repository rules before enabling jobs. Configure the checks you need explicitly. An App with bypass permissions can update the branch without satisfying pull request rules.

Jobs can publish up to 4 MiB of changes to regular UTF-8 files. The limit includes the full JSON-encoded contents of each changed file, its path and mode. Jobs cannot change `.factory/` or `.github/workflows/`.

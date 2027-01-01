# Unattended jobs

A `Job` runs a workflow for a labelled GitHub issue, without a person in the loop. The workflow is a function in `.factory/infra.ts`. In it, you mix agents with ordinary code and commands, and decide what happens next from their results.

Factory runs each step of the function and saves its result. It doesn't decide the order of the steps, how many reviews a change needs, or when to give up. If you don't want to write that yourself, use the [workflow that Factory includes](#use-the-included-workflow).

Factory also has a new engine, which will replace the one on this page. See [Jobs on Durable](./durable-jobs.md).

## Write a workflow

This job builds an issue, tests and reviews the result, sends problems back to the builder, and merges the pull request:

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

new Job("feature", {
  event: issues.issue({ labels: ["build"], from: github.collaborators() }),
  container: dev,
  run: async ({ base, edit, exec, review, publish, lock, merge }) => {
    let pull = await publish(await edit(builder));

    return lock("merge", async () => {
      for (let round = 1; round <= 5; round++) {
        const main = await base();
        if (main.sha !== pull.base) {
          pull = await publish(await edit(builder, { at: pull, base: main }));
        }

        const tests = await exec("npm test", { at: pull });
        const opinion = await review(reviewer, { at: pull, context: { tests } });
        if (tests.code === 0 && opinion.verdict === "approved") {
          if (await merge(pull, [tests, opinion])) return `It merged #${pull.number}.`;
        } else {
          const findings = opinion.summary;
          pull = await publish(await edit(builder, { at: pull, context: { findings, tests } }));
        }
      }
      throw new Error("The change was not ready after five rounds.");
    });
  },
});
```

1. `edit` runs the builder in a checkout of the default branch. The builder commits its work there, and `publish` opens a pull request with it.
2. `lock` makes the jobs of this repository take turns for the rest of the workflow. The builds before it run at the same time.
3. If another job has merged in the meantime, the builder merges the new default branch into the pull request and resolves the conflicts.
4. `exec` runs the tests, and `review` asks the reviewer for a verdict. Both get the pull request's exact commit.
5. `merge` merges that commit, or the builder gets the findings and the next round starts.

The text that the workflow returns is posted on the issue. If the workflow throws, the job stops and the error is posted on the issue.

## Steps

The function's argument has the issue as `issue`, the repository's name as `repo`, and these steps:

| Step | What it does |
| :--- | :--- |
| `base()` | Reads the latest commit of the default branch. |
| `edit(agent, { at, base, context })` | Runs an agent that changes the code. Returns the change with its `summary` and the paths of its `files`. |
| `review(agent, { at, verdicts, context })` | Runs an agent that evaluates a commit. Returns its `verdict` and `summary`. |
| `exec(command, { at, env })` | Runs a shell command. Returns its exit `code`, `stdout` and `stderr`. |
| `publish(change, { title, body })` | Opens a pull request with the change. If the change started at a pull request, updates that pull request. |
| `checks(pull, names)` | Waits up to two hours for GitHub Actions checks. Returns the names that `passed` and `failed`. If the default branch moves, it stops waiting and returns the rest as `pending`. |
| `merge(pull, approvals)` | Merges the pull request's exact commit. Returns `false` if the default branch has moved. |
| `comment(text, { on })` | Comments on the issue, or on a pull request of the job. |
| `createIssue({ repo, title, body, pull })` | [Creates an issue in another repository](#steps-create-issues-in-another-repository). Returns its `number` and `url`. |
| `lock(name, { limit }, task)` | Runs `task` when no more than `limit` jobs have the lock. The limit defaults to 1, and you can leave it out. |

`at` is a commit from `base()` or a pull request. The default is the default branch as it is now.

`edit`, `review` and `exec` each run in a new container with a fresh checkout. They also accept a `name` for messages, the `secrets` that they need, and a [`container` of their own](#steps-choose-a-container-for-a-step). A step that fails throws an error, which the workflow can catch. For example, `edit` and `review` throw when the agent replies that it's blocked.

Steps that don't depend on each other can run at the same time:

```ts
const [tests, opinion] = await Promise.all([
  exec("npm test", { at: pull }),
  review(reviewer, { at: pull }),
]);
```

### Tell agents what to do

An agent's `systemPrompt` is a file in `.factory/` on the default branch. The agent's input is JSON with the `issue`, the `base` commit, the pull request as `candidate`, and everything in `context`.

A reviewer chooses between `approved` and `fix`. Set `verdicts` to ask another question, and use the answer in your code:

```ts
const { verdict } = await review(planner, { verdicts: ["small", "large"] });
if (verdict === "large") return "This issue needs a plan from a person.";
```

Agents' summaries are posted in public places such as the pull request. The hub keeps up to 16,000 characters of each summary.

To get a text apart from the summary, describe it in `notes`. The result of `edit` or `review` then has the agent's text as `notes`, with up to 30,000 characters. It's an empty string if the agent has nothing to note, and `undefined` if it gave no answer:

```ts
const change = await edit(builder, { notes: "Facts about the API that its docs don't mention, with your evidence." });
```

### Run commands

A command can use `FACTORY_BASE_SHA`, the default branch's commit that the checkout includes, and `FACTORY_BASE_DIR`, a separate checkout of that commit. Use a script from `FACTORY_BASE_DIR` to decide which tests to run, because an agent can change the one in its own checkout.

Don't put text from an issue into a command, since the shell would run it. Pass it in `env`:

```ts
await exec('node "$FACTORY_BASE_DIR/.factory/check-title.mjs" "$TITLE"', { at: pull, env: { TITLE: issue.title } });
```

### Use secrets

List the names of the [outpost secrets](./secrets.md#outpost-secrets) that the workflow uses in the job's `secrets`. Then name them on each step that needs them:

```ts
new Job("feature", {
  // …
  secrets: ["TEST_API_TOKEN"],
  run: async ({ exec }) => {
    await exec("npm test", { secrets: ["TEST_API_TOKEN"] });
  },
});
```

Other steps don't get the secret. Code in the checkout can read it, so grant only the access that the step needs. A missing or empty secret prevents the step from starting.

### Choose a container for a step

Steps run in the job's `container`, unless they name another one. For example, this job builds in a large container, reviews in a small one, and runs its live tests in one that has a browser and no agent:

```ts [.factory/infra.ts]
const large = new Container("large", {
  image: "./Dockerfile",
  instanceType: "standard-4",
  runtimes: [claude.runtime],
});
const small = new Container("small", { instanceType: "standard-1", runtimes: [claude.runtime] });
const browser = new Container("browser", { image: "./browser.Dockerfile" });

new Job("feature", {
  // …
  container: large,
  secrets: ["TEST_API_TOKEN"],
  run: async ({ edit, exec, review, publish, merge }) => {
    const pull = await publish(await edit(builder));
    const [opinion, tests] = await Promise.all([
      review(reviewer, { at: pull, container: small }),
      exec("npm run test:live", { at: pull, container: browser, secrets: ["TEST_API_TOKEN"] }),
    ]);
    await merge(pull, [opinion, tests]);
  },
});
```

The step gets the container's image, machine size, `files`, `runTimeout` and `idleTimeout`. Each step still starts with a fresh checkout, so a file that one step writes isn't there in the next one, whichever containers they use.

An agent needs a container with its runtime. If the container doesn't have it, the step throws before an instance starts. A command doesn't need a runtime, so its container can leave out `runtimes`.

The container doesn't decide which credentials a step gets:

| Credential | Who gets it |
| :--- | :--- |
| Account of a runtime | An agent, only for its own runtime. A command gets no account |
| Outpost secret | Steps that name it in `secrets` |
| Tokens of the container's `policies` | No step of a job |

So a step in a container that triggers also use doesn't get the tokens or secrets of those triggers. It also can't read or change the [sessions and worktrees that the triggers have saved](./containers.md#which-instance-can-use-saved-state).

### Create issues in another repository

A workflow can report something to another repository, such as a gap in its docs. The hub creates the issue as its GitHub App. The other repository doesn't need an outpost.

1. The hub's owner installs the App on the other repository, and allows it in the [`issueRepos` of the hub's code host](../reference/github.md#hub-classes-codehost). Without this, no job can create issues there.
2. The job lists the repository in its own `issueRepos`.
3. The workflow calls `createIssue`:

```ts
new Job("feature", {
  // …
  issueRepos: ["acme/docs"],
  run: async ({ repo, edit, publish, createIssue }) => {
    const change = await edit(builder, { notes: "Facts about the API that its docs don't mention." });
    const pull = await publish(change);
    // …
    if (change.notes) {
      await createIssue({ repo: "acme/docs", title: `Missing facts from ${repo}`, body: change.notes, pull });
    }
  },
});
```

Write the repository's name in the workflow. Don't take it from an agent's reply.

The issue says that an agent wrote it, and links to the job's issue and to `pull`. The hub treats `body` as untrusted:

- Mentions don't notify anyone, and references such as `#12` don't link to an issue.
- HTML, Markdown links, images, footnotes, tables and formulas show as text, because they can hide text from people. URLs are still links.
- Links to GitHub go through `redirect.github.com`, so that the page that they open doesn't show a reference.
- Code blocks stay as they are, but only common languages are kept. Copy code from a block and not from inline code, which can have an invisible character after an `@` or a `#`.

`createIssue` can't edit an issue, or add labels or assignees. Bots never match `from`, so the new issue doesn't start a trigger or a job, even if a person adds a label to it.

An agent can still read the issue's text if a person copies it into an issue of their own. If the other repository has an outpost, this also happens when a person mentions its agent in a comment on the issue. Read the text first, including the ends of long lines in code blocks.

The issue shows the name of the job's repository. Remember this if that repository is private and the other one is public.

If the hub restarts, it looks for the issue before it tries again. If it can't create the issue, the step throws. Catch the error if the issue isn't essential. When a deploy finds that a job can't create issues in one of its `issueRepos`, it goes on with a warning.

## Rules for workflow code

The hub doesn't keep the function in memory while an agent works for an hour. Each time a step finishes, it runs the function again from the start, and gives it the saved results of the steps that already finished. **Your code runs many times, but each step runs once.** This is how a job survives a restart of the hub.

So the function must make the same decisions every time it runs:

- Decide only from the issue and from the results of steps.
- Wait only for steps. The function has no network access, so use `exec` to call other programs.
- Don't keep state outside the function. A variable outside it starts from its first value every time.

`Date` and `Math.random()` are safe, since they give the same values every time. If the function asks for different steps than before, the job stops and says so. A job also stops after 500 steps.

## Start a job

Open an issue with the job's label, or add the label later. Factory checks the issue's author against `from`. When someone adds a label, they must also match `from`. With multiple labels, the issue must have all of them and the added label must be among them. To listen only for added labels, set `actions: ["labeled"]`.

If a job stops, fix the cause and apply the label again. This starts a new job with the issue's current text, and a new branch. The job's earlier pull request stays as it is. Factory ignores the label while the job is queued or running on the issue, and after it merged a pull request for it.

A job keeps the config that it was queued with. The hub saves the workflow, the files that it imports, the agents' settings and the version of Factory's SDK, so a deploy doesn't change a running job. A job that you [pause](#pause-and-resume-jobs) before it does any work is the exception. Two things come from elsewhere:

- The agents' prompts and startup files come from the commit that the step's checkout is based on.
- If you remove the job, its container, or a runtime, a secret or another container that its steps use, its running jobs stop.

## When an account runs out of usage

If Claude Code or Codex reports that the account has reached its usage limit, Factory waits without spending a retry. The issue shows when Factory will try again. If the CLI gives no reset time, a time in the past or a time more than seven days and an hour ahead, Factory tries again in 30 minutes. A later limit updates the same comment.

While the account is out of usage, jobs across the hub wait at steps that need it. Commands and agents on other accounts can still run, subject to the workflow's locks. You can [pause the job](#pause-and-resume-jobs) during the wait. It needs both the account to reset and the pause to end before it continues.

Factory restores the interrupted step's [checkout and session](../internals/runner-execution.md) in a new container. This includes local commits and uncommitted files that Git tracks or doesn't ignore. If Factory can't restore the checkout, it starts the step over. If it can't restore the transcript, it starts a new session in the restored checkout. You don't need to change your workflow.

## Pause and resume jobs

You can pause the job of an issue, or all jobs of a repository, and resume them later. For example, pause the queue while you change your reviewer's prompt.

```bash [Terminal]
factory jobs pause --repo acme/api --issue 277
factory jobs resume --repo acme/api --issue 277
```

Without `--issue`, the commands apply to the whole repository. They need a role on the hub that grants [`jobs:pause`](../reference/github.md#hub-classes-access).

While a job is paused:

- An agent or command that is already running finishes, and the hub saves its result. One that still waits for a container doesn't start, and the hub sends it again when you resume the job.
- A merge or another step that the hub has already begun finishes too.
- No other step starts.
- Time limits stop, such as the two hours for `checks`.
- New issues with the job's label join the queue and wait.

A job that has done some work continues from its last step, with the config that it was queued with. A job that hasn't started any work takes the outpost's current config when you resume it. Reading the default branch and getting a lock don't count as work.

### Pause a job from GitHub

Give the job selectors for the events that pause and resume it. Here, the label `paused` pauses the job of an issue, and removing the label resumes it:

```ts
const maintainer = github.user("alice");

new Job("feature", {
  // …
  pause: issues.issue({ actions: ["labeled"], labels: ["paused"], from: maintainer }),
  resume: issues.issue({ actions: ["unlabeled"], labels: ["paused"], from: maintainer }),
});
```

An issue that you open with both labels starts paused. To use comments, pass `issues.issueComment({ mention: "/pause", from: maintainer })`. Only the person who adds the label or writes the comment has to match `from`, and not the author of the issue. If an event matches both `pause` and `resume`, the job is paused.

An event on an issue applies to this job on that issue. Factory ignores events on pull requests. An event without an issue, such as a message in a chat channel, applies to this job on all issues of the repository.

### Combine pauses

The pause of an issue and the pause of its repository are independent. If both are paused, the job continues when you have resumed both.

`factory jobs resume` also ends the pauses that events made, for the issue or the repository that you name. An event only ends a pause that an event made, so removing a label doesn't resume what you paused with the CLI.

### Paused jobs and locks

A paused job that has done some work keeps the locks that it has, because its workflow relies on them. Other jobs that need the lock wait until you resume it. The [included workflow](#use-the-included-workflow) has a lock from its first step to its last. With the default `maxParallel` of 1, pausing a job that has started also holds up every other job with that workflow. `factory jobs pause` prints the locks that each job keeps.

A paused job that waits for a lock lets the jobs behind it go first, and gets its place back when you resume it.

## Take turns

Jobs of a repository run at the same time. Use `lock` where they must not. Jobs get the lock in the order that they ask for it, and lose it when the task ends or the job stops. All jobs of the repository share the locks, so two jobs with different workflows take turns if they use the same name.

This job has at most three builders at work in the repository:

```ts
const change = await lock("build", { limit: 3 }, () => edit(builder));
```

If jobs ask for different limits, the lowest one applies. If a job needs two locks at the same time, take them in the same order in every workflow. Otherwise two jobs can wait for each other forever.

Every running agent or command needs an instance of its container, and waits if [`maxInstances`](./containers.md) are in use. The limit applies to each container separately. Builders can run your tests at the same time, so give anything that they create outside the container a unique name.

## What Factory guarantees

Your workflow decides what a change has to pass. The hub makes sure that the steps mean what they say, whatever the workflow does:

- Agents and commands can't write to GitHub, and `createIssue` gives them no token. They get a read-only clone, no policy tokens, and only the secrets that the step names. Only the hub publishes and merges, and the workflow can only ask for it.
- `merge` needs at least one approval, and every approval must be a positive result for the exact commit. An `approved` verdict, a command that exited with 0, and checks that all passed are positive. An approval of an earlier commit doesn't count, so a change after the review can't be merged by mistake.
- `merge` fast-forwards the default branch to the approved commit, without a force push. The commit must include the latest default branch, or `merge` returns `false`.
- The pull request must still be open, ready for review, and on the commit that the hub published. If someone else changed it, the step fails.
- Changes to `.factory/` and `.github/workflows/` are refused.

`merge` only checks the approvals that you pass to it. If a reviewer asked for a fix, your code has to act on it.

The GitHub App must be able to fast-forward the default branch. GitHub calls this an [indirect merge](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/incorporating-changes-from-a-pull-request/about-pull-request-merges#indirect-merges). An App with bypass permissions can update the branch without satisfying pull request rules, so pass the checks that you need to `merge`.

A change can have up to 4 MiB of regular UTF-8 files. The limit includes the full JSON-encoded contents of each changed file, its path and mode. If the agent leaves uncommitted changes, exceeds the limit or omits the verdict, the runner asks it to correct this in the same checkout, up to two times.

If a container disappears, the hub runs the step again in a new one, up to three times. Make a command safe to repeat if it changes something outside its container.

## Use the included workflow

`reviewedPullRequest` returns a workflow for a graph of agents. It's written with the steps on this page, in [one file](https://github.com/notationlabs/factory/blob/main/packages/factory/workflows/reviewed-pull-request.ts) that you can copy and change.

```ts [.factory/infra.ts]
import { reviewedPullRequest } from "@notation/factory/workflows";

new Job("feature", {
  event: issues.issue({ labels: ["build"], from: github.collaborators() }),
  container: dev,
  secrets: ["TEST_API_TOKEN"],
  run: reviewedPullRequest({
    requiredChecks: ["integration-tests"],
    workflow: (node) => {
      const implement = node("implement", { agent: builder });
      const check = node("review", [implement], { agent: reviewer });
      const test = node("test", [implement], {
        agent: tester,
        check: 'node "$FACTORY_BASE_DIR/.factory/check.mjs"',
        secrets: ["TEST_API_TOKEN"],
      });
      return node("sign-off", [check, test], { agent: lead });
    },
  }),
});
```

Declare the builder first, and return the node that signs off the work. Every other node must lead to the sign-off. The workflow does this:

1. The builder implements the issue, and the hub opens a pull request.
2. The other agents run once the agents that they depend on have approved. They get the results so far as `results`.
3. Before and after the sign-off, the `requiredChecks` of GitHub Actions must pass.
4. If an agent replies `fix`, or a check fails, the builder gets the findings and all reviews start again. It allows three repairs.
5. The hub merges the commit that was signed off. If the default branch has moved, the builder integrates it and the reviews start again. It allows ten of these updates.

The results of each round are posted on the pull request. Jobs with this workflow run one at a time in a repository. Set `maxParallel` to let several of them build at the same time, from 1 to 10:

```ts
reviewedPullRequest({ maxParallel: 3, workflow: (node) => { /* … */ } });
```

Reviews and merges still take turns. A job that has built its change waits for its turn. If the default branch moved while it was building or waiting, the builder integrates it before the reviews start. The builds use a lock with the name `jobs`, and the rest uses `merge`.

To report what the builder learned to another repository, set `followUp`, and list the repository in the job's `issueRepos`:

```ts
new Job("feature", {
  // …
  issueRepos: ["acme/docs"],
  run: reviewedPullRequest({
    followUp: {
      repo: "acme/docs",
      title: "Missing facts about the API",
      notes: "Facts about the API that its docs don't mention. For each one, give your evidence and the test code.",
    },
    workflow: (node) => { /* … */ },
  }),
});
```

`notes` tells the builder what to write down. The reviewers see its notes with its results. After the merge, the hub [creates an issue](#steps-create-issues-in-another-repository) with the notes of the last build that gave any. Without notes, it creates no issue. If it can't create the issue, the merge stays, and the job's issue gets the error and the notes.

`check` is a command that runs before the node's agent. It prints a JSON array with the name and the status of each test, and nothing else on standard output:

```json
[
  { "name": "create a record", "status": "passed" },
  { "name": "delete a record", "status": "skipped" }
]
```

The agent gets the results as `tests`. A failed or skipped test requests a repair even if the agent approves. So does a command that fails, times out or prints something else.

A node can run in a [container of its own](#steps-choose-a-container-for-a-step), which its check uses too. Set `checkContainer` to run the check somewhere else:

```ts
const test = node("test", [implement], {
  agent: tester,
  container: small,
  check: 'node "$FACTORY_BASE_DIR/.factory/check.mjs"',
  checkContainer: browser,
  secrets: ["TEST_API_TOKEN"],
});
```

Nodes without a `container` use the job's. If you name a container on any node, the deploy of the outpost fails when an agent's runtime is missing from its container. Otherwise, the job stops when it reaches that agent.

## Move from `workflow` to `run`

Before version 0.15, a job had this graph as its own options, `workflow` and `requiredChecks`. These options still work, and a later version will remove them. To move a job, pass them to `reviewedPullRequest`, and list the secrets of all nodes on the job:

```diff
 new Job("feature", {
   event: issues.issue({ labels: ["build"], from: github.collaborators() }),
   container: dev,
-  requiredChecks: ["integration-tests"],
-  workflow: (node) => { /* … */ },
+  secrets: ["TEST_API_TOKEN"],
+  run: reviewedPullRequest({
+    requiredChecks: ["integration-tests"],
+    workflow: (node) => { /* … */ },
+  }),
 });
```

Upgrade the hub first, since an older hub can't evaluate `run`. Jobs that are queued or running during the upgrade continue after it. They wait until each repository's container has been built again, for up to three hours. If a repository's outpost can't be deployed, its jobs stop.

# Triggers & Worktrees

A `Trigger` connects a channel selector to an agent, a container, and an optional git branch function in Notation Factory. When a GitHub webhook arrives, the router verifies the signature and author permissions, saves the delivery durably, reacts on the thread, and dispatches the run into a serialized per-worktree queue with live progress updates.

## Declaring triggers

Declare a `Trigger` in `.factory/infra.ts` with its event selector, agent, container, and optional worktree routing:

```ts [.factory/infra.ts]
new Trigger("mention", {
  event: gh.issueComment({
    actions: ["created", "edited"],
    mention: "@claude",
    from: github.collaborators(),
  }),
  worktree: (event) => `issue-${event.issue.number}`,
  base: "main",
  agent: coder,
  container: dev,
});
```

| Field | Description |
| :--- | :--- |
| `event` | Required channel selector built with `gh.issue` or `gh.issueComment` |
| `agent` | Required `Agent` whose runtime is listed in `container.runtimes` |
| `container` | Required `Container` that hosts the run |
| `worktree` | Optional function returning a branch name string or `undefined` |
| `base` | Optional starting branch when creating a new worktree branch; requires `worktree` |

Setting `base` without `worktree` or targeting a container that lacks the agent's runtime throws when `.factory/infra.ts` is evaluated.

## GitHub event selectors

GitHub channels expose two selector builders: `gh.issue` for `issues` webhooks and `gh.issueComment` for `issue_comment` webhooks on both issues and pull requests.

| Selector | Supported actions |
| :--- | :--- |
| `gh.issue(opts)` | Defaults to `"opened"`; supports `"opened"`, `"edited"`, `"reopened"`, `"labeled"`, and `"unlabeled"` |
| `gh.issueComment(opts)` | Defaults to `"created"`; supports `"created"` and `"edited"` |

Both selectors accept four optional filters alongside the required `from` field:

| Filter | Behavior |
| :--- | :--- |
| `actions` | Array of webhook actions that match this trigger |
| `mention` | Case-insensitive handle matched at word boundaries; on `"edited"`, must be newly added |
| `listen` | Label that keeps a `mention` trigger listening on the issue; defaults to `<mention without @>:listening`; `false` turns it off |
| `labels` | Array of label names that must all be present on the issue, compared case-insensitively |
| `from` | Required author rule or array of author rules controlling who can start a run |

Mention matching follows GitHub handle boundaries, so `@claude` matches `@Claude` without matching longer usernames or email addresses. When watching `"edited"` events, Factory compares the previous body and fires only if the edit introduced the mention.

When a mention starts a run, the router adds the trigger's `listen` label to the issue or pull request. It also removes the listen labels of the outpost's other agents, so listening moves to the agent that was mentioned. While the label is there, each new comment matches the trigger without the mention. These don't match:

- A comment that mentions another agent in the repo's outpost, such as `@droid`. That agent runs instead, if it has a trigger for the comment.
- An edit, unless it adds the mention.

A comment from one person to another, such as `@bob what do you think?`, still starts a run. The agent reads it and decides whether to reply. If the comment asks nothing of it, the agent ends its turn with no reply, and the router deletes the run's progress message. See [Agents](./agents.md#built-in-runner-prompt).

Only a `gh.issueComment` trigger listens. On a `gh.issue` trigger, `listen` only names the label to add, so give the issue trigger and the comment trigger for an agent the same label. The default does this.

To stop the agent listening, remove the label. Removing a label needs triage access to the repo. The next mention adds the label again. Each agent has its own label, so a comment on an issue that several agents listen on starts a run for each of them.

### Starting a new session

An agent resumes its session on each run in the same conversation. To start a new session, begin a comment with `/new`:

```md
@claude /new The parser is fixed on main. Now update the docs.
```

If the agent is listening on the issue, you can leave out the mention. The comment starts a run only if it matches the trigger, like any other comment.

The new session doesn't remember the agent's earlier turns, but its first prompt has the whole thread. The worktree keeps its files. Later comments resume the new session. If the comment is only `/new`, the agent is told to start no work and to reply that the session is ready.

`/new` works only at the start of a comment, on its own or after the trigger's mention. It has no effect in an issue's opening post.

### Compacting a session

A long session uses more tokens on each run, and can fill the model's context window. To have the agent's CLI replace the session's history with a summary, begin a comment with `/compact`:

```md
@claude /compact Keep the plan and the names of the failing tests.
```

The text after `/compact` says what the summary should keep, and you can leave it out. The agent doesn't act on it, so ask for other work in another comment. The reply gives the session's size before and after:

```md
Compacted the session. It had about 120k tokens, and now has about 4k.
```

The session keeps its ID and its worktree. The agent's next run gets any messages that it hadn't read. If the agent has no session in the conversation, the reply says so.

| Runtime | `/compact` |
| :--- | :--- |
| Claude Code | Compacts. The new size leaves out the system prompt and the tools |
| Codex | Compacts, but ignores the text after the command |
| Droid | Compacts |
| Cursor Agent | Can't compact outside its interactive interface, so the reply suggests `/new` |

Like `/new`, the command works only at the start of a comment, on its own or after the trigger's mention.

## Author trust selectors

Every selector requires `from`. Pass a single rule or an array of rules built from `@notation/factory-github`:

| Selector | Behavior |
| :--- | :--- |
| `github.collaborators()` | Matches non-bot users with `admin`, `maintain`, or `write` permission on the repo |
| `github.user(login)` | Matches a specific non-bot GitHub login case-insensitively |
| `github.user(id)` | Matches a numeric GitHub account ID, which still matches after the user renames their account |
| `github.team("org/team-slug")` | Matches active members of the team, in an org where the hub's GitHub App is installed |

`github.team()` needs the App's organization permission Members read. The hub doesn't ask for it on its own, so pass `permissions: { members: "read" }` to the hub's `github.Connection`, and each installation owner must accept the App's new permissions once. The router asks GitHub about team membership and write access, and keeps each answer for up to one minute.

Bot accounts never match any `from` selector, and comments created by the hub's own GitHub App are ignored before matching so agent replies never trigger recursive loops.

## Branch worktrees vs scratch worktrees

When a trigger fires, the deployer evaluates `.factory/infra.ts` again in the isolated Worker Loader and calls the `worktree` function with the webhook payload without network access.

```mermaid [Worktree routing]
flowchart LR
  T["Trigger match"] --> W{"worktree(event)"}
  W -- "returns branch name" --> B["/data/worktrees/&lt;repo&gt;/&lt;branch&gt;/"]
  W -- "omitted or undefined" --> S["/data/scratch/&lt;conversation&gt;/"]
```

| Mode | Checkout behavior |
| :--- | :--- |
| Branch worktree | Restores saved bundle, checks out `origin/<branch>`, or cuts `<branch>` from `base` |
| Scratch worktree | Restores saved bundle, or detaches `HEAD` at `origin/<defaultBranch>` |

Branch worktrees live at `/data/worktrees/<repo>/<branch>/` and are shared across any trigger or conversation on the same container returning that branch name. Returned strings must be valid git branch names up to 200 characters without double dots, double slashes, trailing slashes, or `.lock` suffixes.

Scratch worktrees live at `/data/scratch/<conversation-slug>/` and are isolated per `(container, conversation)`. Leaving `worktree` undefined or returning `undefined` selects a scratch worktree.

## Queuing and duplicate handling

Factory deduplicates webhook retries and serializes concurrent worktree access across two layers:

1. **Webhook deduplication** – The router persists every matched delivery in a `DeliveryInbox` Durable Object keyed by connection and delivery ID before returning `202`. Duplicate deliveries from GitHub are ignored immediately.
2. **Per-worktree sequential lock** – Inside the container runner, runs acquire an in-memory lock keyed by `branch:<repo>:<branch>` for branch worktrees or `scratch:<conversation>` for scratch worktrees. Runs on different branches execute concurrently, while runs on the same worktree queue in order.

A queued run fetches thread messages from the router only when it leaves the queue and begins executing. If an earlier queued run already showed the same agent every current message body – and the run was not started by a non-message event such as `"labeled"` – the runner skips the redundant run silently without posting a duplicate reply.

## Live replies and progress

Before dispatching to a container, the router reacts with 👀 (`eyes`) on the triggering comment or issue opening post. As the agent runs:

- **Streaming edits** – The runner reads the agent's `stream-json` output, quotes the latest assistant text or `"Thinking..."` status, and edits a single reply comment at most once every 10 seconds while ignoring repeated identical text.
- **Elapsed clock** – Each progress edit appends a `<sub>` footer with the model's ID and duration, refreshing every 60 seconds when the agent is quiet.
- **Final replacement** – On completion or failure, the runner edits that same comment with the final result or error. If the container stops first, the router edits it to say that the run will resume, and the resumed run edits it again. Runs time out after the container's [`runTimeout`](./containers.md#declaring-a-container), which defaults to 2 hours, or when the agent has had no output for its `idleTimeout`. The error says so.

### Reply footer

The router adds a footer to the end of each run's final reply. The footer is a collapsed `•••` that expands to a table:

```markdown
<details>
<summary>•••</summary>
<br />

| Agent | `@factory` |
| --- | --- |
| Harness | Claude Code 2.1.332 |
| Model | claude-opus-5-5 |
| Effort | High |
| Worktree | feature/login |
| Commit | 3f9c2ab |
| Context | 76k of 200k tokens used, 62% left |
| Run | 4m 12s, 18 turns, $0.84 |
| Container | dev |
| Instance | worktree:feature/login |
| Session ID | k7m2q9 |
| Resume | `factory container resume https://<router>/s/k7m2q9` |
| SSH | `factory container ssh --repo acme/web --branch feature/login` |

</details>
```

- **Agent** is the trigger's mention, or the agent's ID.
- **Harness** is the runtime's name and version.
- **Model** and **Effort** show the settings the CLI reported. For each setting the CLI omits, Factory uses the value from the agent config if set.
- **Worktree** is the branch, or `scratch`. **Commit** is the commit that the worktree is at when the run ends.
- **Context** and **Run** come from the runtime's CLI. The footer leaves out a row that the runtime doesn't report. See each runtime's reference page for what it reports.
- **Container** and **Instance** name the container and its instance, as `worktree:<branch>` or `scratch:<conversation>`.
- **Session ID** is the session's short ID. See [Session IDs](#live-replies-and-progress-session-ids).
- **Resume** appears when a role grants `sessions:resume` on the repo, and **SSH** when a role grants `containers:ssh`. SSH names the conversation instead of the branch for a scratch worktree, and adds `--container` when the outpost has more than one container.

The router adds the footer, not the agent. It removes `@`, `[` and `]` from the text that the runner reports, so they can't mention anyone or make a link. If the reply is longer than GitHub allows, the reply is cut and the footer is kept whole. A silent run, and a run that was skipped because an earlier run read its messages, get no footer.

### Session IDs

The router gives each agent's session a short ID, such as `k7m2q9`, when it first dispatches a run for that repo, conversation and agent. Later runs in the conversation keep the ID. IDs are unique within a hub.

The router keeps a record of what each ID names: the repo, the conversation, the agent, and the container and instance of the conversation's last run. When a run ends, the runner reports the runtime's own session ID, and the router adds it to the record. If a run moves to another container or instance, the record drops the old runtime session ID until the new run reports its own.

When the final reply is posted, the router removes the 👀. It also removes it when it posts a failure notice for a run that couldn't be dispatched. If several triggers start runs for one comment, the first run to finish removes it.

Each posted comment begins with a hidden `<!-- factory:agent=<id> -->` marker so thread history attributes each reply to the agent that wrote it.

## Security and trust boundaries

On non-message `issues` events such as `"labeled"` or `"reopened"`, the router requires both the actor who performed the action and the issue's opening author to satisfy `from`, preventing an untrusted issue body from being triggered automatically by a label change.

When building prompts, Factory tags every thread message with its author, repository role, and `can_trigger_agent` boolean, escaping `<message` and `</message` tags inside message bodies so untrusted text cannot spoof message boundaries.

Two repository practices keep this boundary intact:

- **Scope policy permissions** – Avoid granting `issues: "write"` or `pull_requests: "write"` unnecessarily; any token that lets `gh` read raw issues or post directly via `gh issue view` or `gh api` bypasses the router's trust tags and `<!-- factory:agent=... -->` attribution.
- **Protect the default branch** – Require pull requests on the default branch in GitHub repository settings so an agent with `contents: "write"` cannot push changes directly to `.factory/` and redeploy its own outpost.

## Replaying failed deliveries

If a container is unreachable or its initial image build fails, the router edits its waiting message with the failure reason and preserves the delivery for 7 days. Operators inspect and replay failed dispatches from the hub repository:

```sh [Terminal]
factory infra status
factory infra replay
factory infra replay github/gh/<delivery-id>
```

`factory infra replay` re-dispatches failed triggers against the repository's current outpost configuration and mints fresh tokens. It also re-dispatches lost runs. Anyone in the trigger's `from` can restart a lost run from the link in its notice, without the CLI. See [Lost runs](./containers.md#lost-runs). See [CLI reference](../reference/cli.md) for operator sign-in and command flags.

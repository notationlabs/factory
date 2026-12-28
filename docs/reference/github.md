# `@notation/factory-github`

Integrates GitHub Apps as Notation Factory webhook connections, repository code hosts, policy token minters, and hub access.

## Entrypoints

| Import path | Included exports |
| :--- | :--- |
| `@notation/factory-github` | `Connection`, `CodeHost`, `Access`, `OperatorAuth`, `Policy`, `collaborators`, `team`, `user`, event types |
| `factory-outpost` | Condition on `@notation/factory-github` exporting `Connection.get`, `Policy`, `collaborators`, `team`, `user`, and event and selector types |
| `@notation/factory-github/app` | CLI App utilities: `OPERATOR_CALLBACK_URL`, `createApp`, `appSlug`, `appVisibility`, `readApp`, `requestAppDeletion`, `requestAppChange`, `requestCallbackUrl` |
| `@notation/factory-github/router` | `channel`, `webhookSecret`, `verifySignature`, `mentions`, `CHANNEL_SECRETS`, `CHANNEL_VALUES` |

## Hub classes

### `Connection`

Creates a GitHub App (`github/Connection`), stores its private key and client secret in the router vault, and registers its webhook channel worker:

```ts [factory.infra.ts]
const gh = new github.Connection("gh", { router, org: "acme" });
```

Pass optional `org` to create the App under a GitHub organization instead of your personal account. Call `github.Connection.get(name)` inside `.factory/infra.ts` to obtain a `ConnectionRef`.

Pass optional `app` to use an App that already exists, by its slug, instead of creating one:

```ts [factory.infra.ts]
const gh = new github.Connection("gh", { router, org: "acme", app: "acme-factory" });
```

GitHub returns an App's private key only when it generates the key. So the first `factory infra up` opens a page on your machine that lists what to do on the App's settings page, and takes the private key file and the client secret that you generate there. Factory checks both with GitHub and writes them to the vault. The App keeps its ID and its installations, so outposts don't need to change their `githubApps`. Only the deploy that first creates the connection reads `app`. The App can only serve one hub at a time, since it has one webhook URL, which the deploy sets to the hub's.

The App always holds these permissions: `contents`, `issues`, `pull_requests`, `actions_variables` and `checks` at `write`, and `metadata`, `actions`, `deployments` and `statuses` at `read`. Pass optional `permissions` to give the App more, or to raise one to `write`. An outpost's `Policy` can only get permissions the App holds, so this list is the most any outpost can ask for:

```ts [factory.infra.ts]
const gh = new github.Connection("gh", {
  router,
  org: "acme",
  permissions: { workflows: "write" },
});
```

GitHub has no API to change an App's permissions. When `permissions` adds to the App, the next deploy prints what to set on the App's permissions page and waits for you to save it. Then accept the new permissions on each installation.

The App needs two redirect URLs: `http://127.0.0.1:47219/callback` for CLI sign-in, and `<router>/restart/callback` for restart links. GitHub has no API to add a redirect URL. For an App created before restart links, the next deploy prints the router's URL and opens the App's settings. Add it with **Add Redirect URL** and save. Keep the CLI's URL. Until you do, restart links fail at GitHub with a `redirect_uri` error.

### `CodeHost`

Designates the GitHub connection as the hub's repository source and configures repository allowlists:

```ts [factory.infra.ts]
new github.CodeHost("github", {
  connection: gh,
  allow: [{ owner: "acme", repo: "webapp" }],
});
```

Omit `repo` on a pattern in `allow` to allow all installed repositories under `owner`.

Pass optional `issueRepos` to let jobs [create issues in other repositories](../core/jobs.md#steps-create-issues-in-another-repository). Each entry has a `repo` to create issues in, and `from`, the repositories whose jobs can do it:

```ts [factory.infra.ts]
new github.CodeHost("github", {
  connection: gh,
  allow: [{ owner: "acme", repo: "webapp" }],
  issueRepos: [{ repo: "acme/docs", from: [{ owner: "acme", repo: "webapp" }] }],
});
```

`from` takes the same patterns as `allow`. The App must be installed on `repo`, which doesn't have to be in `allow`. Without `issueRepos`, jobs can't create issues.

`issueRepos` only limits jobs' `createIssue`. A [`Policy`](#outpost-classes-and-selectors-policy) with a `repo` can still give an agent a token for any repository that has the App.

### `Access`

Declares who may do what on the hub. People sign in to the hub with GitHub, through the connection's App:

```ts [factory.infra.ts]
new github.Access("access", {
  connection: gh,
  roles: {
    admin: {
      who: github.user("alice"),
      can: ["deploys:read", "deliveries:read", "deliveries:replay"],
    },
    maintainer: {
      who: [github.team("acme/core"), github.user(1234567)],
      can: ["containers:ssh", "sessions:resume"],
      repos: [{ owner: "acme" }],
    },
    contributor: {
      who: github.collaborators(),
      can: ["sessions:resume"],
    },
  },
});
```

Each role has three fields:

- `who` takes the same author sets as a trigger's `from`. See [Author sets](#outpost-classes-and-selectors-author-sets-from). `collaborators()` matches people with write access to the repo that the request is about.
- `can` lists permissions from the table below.
- `repos` takes the same `{ owner, repo? }` patterns as `CodeHost`'s `allow`. Without `repos`, the role covers every repo that the hub serves.

| Permission | Allows |
| :--- | :--- |
| `deploys:read` | `factory infra status`: each repo's last deploy and its containers' builds |
| `deliveries:read` | `factory infra status`: failed deliveries |
| `deliveries:replay` | `factory infra replay` |
| `containers:ssh` | `factory container ssh` |
| `sessions:resume` | `factory container resume` |
| `jobs:pause` | `factory jobs pause` and `factory jobs resume` |

`sessions:resume` grants a shell in effect. The agent's interactive interface runs commands in the container, with the container's credentials, so give `sessions:resume` only to people you would give `containers:ssh`.

Roles decide who may wake an instance and get the command that connects to it. They don't decide who can connect. On Cloudflare, anyone with access to the Cloudflare account and an SSH key in `authorizedKeys` can connect to a running instance with `wrangler containers ssh`, without any role.

A person may do something if any role matches them, the permission and the repo. Nothing is allowed by default. For example, in the hub above, a person with write access to `acme/web` may resume sessions in `acme/web`, but can't run `factory infra status`.

A role scoped by `repos` or by `collaborators()` sees only its repos' deploys and deliveries, and replays only their deliveries. For `collaborators()`, those repos are the repos that the hub has deployed or has failed deliveries for, where the person has write access.

Anyone with a GitHub account can sign in. The router checks each request against the roles in the router's config, so a change to the roles applies on the next request. The router keeps GitHub's answers about write access and team membership for up to one minute.

### `OperatorAuth`

A shorthand for `Access` with one role. The role lets `users` use `deploys:read`, `deliveries:read` and `deliveries:replay` on every repo:

```ts [factory.infra.ts]
new github.OperatorAuth("operators", {
  connection: gh,
  users: ["alice", 123456],
});
```

Each of `users` is a GitHub login, matched without case, or a numeric account ID. The role is named after the `OperatorAuth`'s ID, so a hub can declare both `OperatorAuth` and `Access` on one connection.

## Outpost classes and selectors

### `Policy`

Requests a 1-hour installation token for the outpost repository (or custom `repo`) with scoped permissions:

```ts [.factory/infra.ts]
const code = new github.Policy("code", {
  permissions: { contents: "write", pull_requests: "write" },
});
```

Valid permission keys accept `"read"` or `"write"`:

```ts [@notation/factory-github]
type PolicyLevel = "read" | "write";

type PolicyOptions = {
  repo?: string;
  permissions: {
    actions?: PolicyLevel;
    actions_variables?: PolicyLevel;
    checks?: PolicyLevel;
    contents?: PolicyLevel;
    deployments?: PolicyLevel;
    issues?: PolicyLevel;
    metadata?: PolicyLevel;
    pull_requests?: PolicyLevel;
    statuses?: PolicyLevel;
    workflows?: PolicyLevel;
  };
};
```

A `Policy` can only get permissions its connection's App holds. The App doesn't hold `workflows` unless the hub passes it in the `Connection`'s `permissions`. A token without `workflows: "write"` can't push changes to `.github/workflows/`.

### `Channel`

Create a channel from a connection reference (`scope` defaults to the outpost repository):

```ts [.factory/infra.ts]
const gh = github.Connection.get("gh").channel({ id: "issues" });
```

| Selector method | Options |
| :--- | :--- |
| `gh.issue(opts)` | `actions?`: `"opened" \| "edited" \| "reopened" \| "labeled" \| "unlabeled"`, defaults to `["opened"]` for triggers and `["opened", "labeled"]` for [jobs](../core/jobs.md). Other options are `mention?`, `listen?`, `labels?` and `from`. Jobs require labels and accept only `opened` and `labeled` to start, and any action to pause or resume. `unlabeled` matches if the removed label is in `labels` and the issue still has the others. |
| `gh.issueComment(opts)` | `actions?`: `"created" \| "edited"`, defaults to `["created"]`; `mention?`, `listen?`, `labels?`, `from` |

On `"edited"` comment triggers with `mention`, only edits that newly add the mention match.

A run started by a mention adds the trigger's `listen` label to the issue. `listen` defaults to `<mention without @>:listening`, such as `claude:listening` for `@claude`. While the issue has the label, a new comment matches without the mention, unless it mentions another agent. Another agent is the `mention` of any GitHub trigger in the repo's outpost. Mentions in code and quotes don't count. A mention that starts a run removes the listen labels of the outpost's other agents from the issue, so only the mentioned agents keep listening. A comment that mentions a person still starts a run, and the agent decides whether to reply. Only comment triggers listen. On an issue trigger, `listen` only names the label to add. Label names in `labels` and `listen` match in any case. Set `listen: false` to need a mention every time. Remove the label from the issue to stop the agent listening.

### Author sets (`from`)

| Helper | Behavior |
| :--- | :--- |
| `github.collaborators()` | Matches non-bot users with `admin`, `maintain`, or `write` role on the repository |
| `github.user(login)` | Matches a specific GitHub login case-insensitively |
| `github.user(id)` | Matches a numeric GitHub account ID, which still matches after the user renames their account |
| `github.team("org/team-slug")` | Matches active members of the team. The App must be installed in the org |

`team()` needs the App's organization permission Members read. An `Access` whose roles name a `team()` asks for it. The hub can't see an outpost's triggers, so for a `team()` in a trigger's `from`, pass `permissions: { members: "read" }` to the `Connection`. Either way, the next deploy asks you to add the permission to the App, and each installation owner must accept it. Until they do, `team()` matches no one in their org. The router logs each failed team check, and says when the permission is missing. A role check that fails this way, when no other role matched, answers the person with that error. The same author sets work in an `Access` role's `who`.

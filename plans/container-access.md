# Container access

This plan adds `factory container ssh` and `factory container resume`, and replaces `OperatorAuth` with roles. It covers the API and the behaviour, not the implementation.

## Roles

A hub declares who may do what with `Access`. It replaces `OperatorAuth`.

```ts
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

- `who` takes the same selectors as a trigger's `from`.
  - `user()` takes a login or a numeric user ID. An ID still matches after the user renames their account.
  - `collaborators()` matches people with write access to the repo that the request is about.
  - `team()` matches active members of a team in an org where the GitHub App is installed. It needs the App's organization permission Members read, so each installation owner must approve the permission again. The same change makes `team()` work in trigger `from`, where the router skips it today.
- `can` lists permissions from the table below.
- `repos` takes the same `{ owner, repo? }` patterns as the code host's `allow`. Without it, the role covers every repo that the hub serves.

A person may do something if any role matches them, the permission and the repo. Nothing is allowed by default.

| Permission | Allows |
| --- | --- |
| `deploys:read` | `factory infra status`: each repo's last deploy and its containers' builds |
| `deliveries:read` | `factory infra status`: failed deliveries |
| `deliveries:replay` | `factory infra replay` |
| `containers:ssh` | `factory container ssh` |
| `sessions:resume` | `factory container resume` |

A role scoped by `repos` or by `collaborators()` sees only its repos' deploys and deliveries, and replays only their deliveries. For `collaborators()`, those are the repos that the hub has deployed or has failed deliveries for, where the person has write access.

`OperatorAuth({ users })` stays as a shorthand for one role with the first three permissions on every repo. `users` takes logins and IDs, as it does now.

The restart link on a lost run is unchanged. It still checks the trigger's `from`, not the roles.

Any GitHub user can sign in. Each request is checked against the roles. A change to the roles applies on the next request. GitHub membership, for `collaborators()` and `team()`, is cached for up to one minute.

Roles work only with GitHub sign-in. `cloudflare.OperatorAuth` still can't sign in to the router.

## Finding the hub

`ssh` and `resume` run in an outpost repo, which doesn't name its hub. The CLI finds the hub in this order:

1. The `--hub <url>` flag.
2. `hub` in `.factory/config.ts`.
3. Each hub that you have signed in to, asked whether it serves the repo.

If no hub serves the repo, the command fails and says to sign in with `factory infra sign-in <url>`.

## `factory container ssh`

```
factory container ssh [--repo <owner/name>] [--container <name>]
                      [--branch <branch> | --conversation <id>] [--hub <url>] [-- <cmd...>]
```

- Opens a shell in a container instance, or runs `<cmd...>` and exits with its exit code.
- `--repo` defaults to `repo` in `.factory/config.ts`, then the `origin` remote.
- `--container` is needed only when `.factory/` declares more than one container.
- `--branch` picks the instance of that branch's worktree. `--conversation` picks the instance of that conversation's scratch worktree. They can't be used together.
- Without either, the CLI lists the container's instances and asks which one to use. The list has each instance that has run at least once, and whether it is running now.
- An instance is named by its repo, its container, and `worktree:<branch>` or `scratch:<conversation>`.
- If the instance sleeps, the CLI wakes it. The worktree is restored from its last save, and the container gets the same credentials as for a run. The instance stays awake until you disconnect.
- If the container is already running its maximum number of instances, the command fails and says so.
- Changes that you make in the shell are not saved. They are lost when the instance sleeps, unless a run saves the worktree first.
- Needs `containers:ssh` on the repo.

## `factory container resume`

```
factory container resume [<session>] [--repo <owner/name>] [--hub <url>]
```

- Opens the agent's interactive interface on its session, in the session's worktree.
- `<session>` is a session ID, such as `k7m2q9`, or a session URL, such as `https://<router>/s/k7m2q9`. A URL names its hub, so `--hub` isn't needed.
- Without `<session>`, the CLI lists the sessions in the repo that you may resume, and asks which one to use.
- Wakes the instance as `ssh` does, and restores the worktree and the agent's transcript before it attaches.
- While you are attached, new runs in the same worktree wait. Each waiting run posts a notice once, which says that someone has the session open. The runs start when you disconnect.
- The worktree and the transcript are saved every minute while you are attached, and again when you disconnect. The next run continues from your session.
- Needs `sessions:resume` on the session's repo.

## Session IDs

- The router gives a session a short ID when it first dispatches a run for that repo, conversation and agent. Later runs in the conversation keep the ID.
- IDs are unique within a hub.
- The ID names the repo, the container, the instance, the conversation and the agent, so `resume` needs no other flags.
- The runner reports the runtime's own session ID to the router. If the runtime starts a new session, for example because the conversation's runs moved to another worktree, the short ID points at the new one.

## Reply footer

The router adds a footer to the end of each reply that it relays. The footer is one line, and it expands to a table:

```markdown
<details>
<summary><sub>Opus 5.5 • <code>feature/login</code> • 62% context left</sub></summary>

| | |
| --- | --- |
| Agent | `@factory`, on Claude Code 2.1.332 |
| Model | `claude-opus-5-5`, effort high |
| Worktree | `feature/login` at `3f9c2ab` |
| Context | 76k of 200k tokens used, 62% left |
| Run | 4m 12s, 18 turns, $0.84 |
| Container | `dev`, instance `worktree:feature/login` |
| Session ID | `k7m2q9` |
| Resume | `factory container resume https://<router>/s/k7m2q9` |

</details>
```

- The one-line summary has the model, the worktree, and how much of the context window is left. A scratch worktree shows as `scratch`.
- The table rows are:
  - **Agent:** the agent's mention and the runtime's name and version.
  - **Model:** the model ID and the effort, when the agent sets one.
  - **Worktree:** the branch and the commit that the worktree is at when the run ends.
  - **Context:** tokens used, the model's context window, and the share left.
  - **Run:** how long the run took, its turns, and its cost.
  - **Container:** the container and the instance name, as `ssh` takes them.
  - **Session ID:** the short ID.
  - **Resume:** the command, which appears only when a role grants `sessions:resume` on the repo.
- The footer leaves out a row, or a part of the summary, that the runtime doesn't report. If it has no context figure, the summary leaves out the context part.
- The router adds the footer, not the agent, so it is always exact.

## Runtime contract

`RuntimeOutput` gains optional fields for the footer:

```ts
type RunStats = {
  /** For example "Opus 5.5". */
  modelName?: string;
  /** The runtime CLI's version. */
  version?: string;
  contextUsed?: number;
  contextWindow?: number;
  turns?: number;
  costUsd?: number;
};
```

A runtime can also implement one optional method:

```ts
type Interactive = {
  argv: string[];
  env?: Record<string, string>;
};

/** The command that opens the runtime's interactive interface on `sessionId`. */
interactive?(sessionId: string): Interactive;
```

`resume` runs it in the session's worktree. On a runtime without it, `resume` fails with a message that names the runtime.

| Runtime | `argv` |
| --- | --- |
| Claude | `claude --resume <id>` |
| Droid | `droid --resume <id>` |
| Cursor | `agent --resume <id>` |

A resumed Cursor session doesn't have the runner's system prompt, because the runner sends it as part of each run's input.

## Provider contract

A hub provider's deployer can implement two optional methods:

```ts
type Instance = {
  repo: string;
  container: string;
  /** `worktree:<branch>` or `scratch:<conversation>`. */
  name: string;
  running: boolean;
};

type ShellRequest = Omit<Instance, "running"> & {
  /** Runs this instead of an interactive shell. */
  command?: string[];
  /** Restores this session's transcript, and holds the worktree, for `resume`. */
  session?: { conversation: string; agent: string };
};

type ShellAccess = {
  /** What the CLI runs on the user's machine, attached to the terminal. */
  argv: string[];
  env?: Record<string, string>;
  /** When the instance may sleep again, unless the CLI asks again. */
  leaseUntil: number;
};

instances?(repo: string, container: string): Promise<Instance[]>;
/** Wakes the instance, restores its worktree, keeps it awake until `leaseUntil`, and says how to connect. */
shell?(request: ShellRequest): Promise<ShellAccess>;
```

- The router checks the roles before it calls either method.
- The CLI calls `shell` again before `leaseUntil` for as long as the connection is open. A lease keeps the instance awake even when no run is active.
- On a provider without these methods, `ssh` and `resume` fail with a message that names the provider.

What `argv` runs, and what else it needs, is up to the provider:

| Provider | `argv` | Also needs |
| --- | --- | --- |
| Cloudflare | `ssh -o ProxyCommand="wrangler containers ssh %h" cloudchamber@<instance id> [-- <cmd...>]` | OpenSSH, `wrangler login` with write access to the account's containers, and your public key in `cloudflare.Deployer`'s `authorizedKeys` |
| Railway (hypothetical) | `railway ssh -p <project> -s <service> -e <environment> [-- <cmd...>]` | `railway login`, and an SSH key registered with Railway |

On Cloudflare:

- `<instance id>` is the Durable Object ID of the instance.
- `authorizedKeys` takes `{ name, publicKey }` entries. Only `ssh-ed25519` keys are accepted, and the deployer rejects other key types.
- `argv` goes through `ssh` rather than `wrangler containers ssh` alone, because wrangler drops the remote command's exit code.

The Railway provider doesn't deploy outposts yet, and Railway has no instance for each worktree. Its row shows the shape of the command, not something that works.

On these providers, a role lets someone wake an instance and get the command. To connect, they also need access to the provider's account.

## Not in this plan

- An author selector, for the person who started a conversation.
- Access without an account on the provider, so that roles alone decide who connects. On Cloudflare this might be possible with the API's SSH tokens or with SSH user certificates, but neither is documented for this use.
- Saving changes made in a `factory container ssh` shell.

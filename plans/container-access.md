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
      who: [github.team("acme/core"), github.user("bob")],
      can: ["containers:ssh", "sessions:resume"],
      repos: ["acme/*"],
    },
    contributor: {
      who: github.collaborators(),
      can: ["sessions:resume"],
    },
  },
});
```

- `who` takes the same selectors as a trigger's `from`. `collaborators()` matches people with write access to the repo that the request is about.
- `can` lists permissions from the table below.
- `repos` takes repo patterns, like the code host's `allow`. Without it, the role covers every repo that the hub serves.

A person may do something if any role matches them, the permission and the repo. Nothing is allowed by default.

| Permission | Allows |
| --- | --- |
| `deploys:read` | `factory infra status`: each repo's last deploy and its containers' builds |
| `deliveries:read` | `factory infra status`: failed deliveries |
| `deliveries:replay` | `factory infra replay` |
| `containers:ssh` | `factory container ssh` |
| `sessions:resume` | `factory container resume` |

A role scoped by `repos` sees only those repos' deploys and deliveries, and replays only their deliveries.

`OperatorAuth({ users })` stays as a shorthand for one role with the first three permissions on every repo.

Everyone signs in with GitHub, as operators do now. The router checks the roles on every request, so a change to the roles applies on the next request.

## `factory container ssh`

```
factory container ssh [--repo <owner/name>] [--container <name>]
                      [--branch <branch> | --conversation <id>] [-- <cmd...>]
```

- Opens a shell in a container instance, or runs `<cmd...>` and exits with its exit code.
- `--repo` defaults to `repo` in `.factory/config.ts`, then the `origin` remote.
- `--container` is needed only when `.factory/` declares more than one container.
- `--branch` picks the instance of that branch's worktree. `--conversation` picks the instance of that conversation's scratch worktree. They can't be used together.
- Without either, the CLI lists the container's instances and asks which one to use.
- An instance is named by its repo, its container, and `worktree:<branch>` or `scratch:<conversation>`.
- The CLI wakes the instance if it sleeps, and keeps it awake until you disconnect.
- Needs `containers:ssh` on the repo.

## `factory container resume`

```
factory container resume [<session>] [--repo <owner/name>]
```

- Attaches to an agent's session in the agent's interactive interface, in the session's worktree.
- `<session>` is a session ID, such as `k7m2q9`, or a session URL, such as `https://<router>/s/k7m2q9`.
- A bare ID is looked up in each hub that you have signed in to.
- Without `<session>`, the CLI lists the sessions in the repo that you may resume, and asks which one to use.
- Wakes the instance and keeps it awake, as `ssh` does.
- Needs `sessions:resume` on the session's repo.

## Session IDs

- The router gives each session a short ID when its first run starts. Each agent has one session in a conversation, and later runs in the conversation keep its ID.
- IDs are unique within a hub.
- The ID names the repo, the container, the instance and the agent, so `resume` needs no other flags.

## Reply footer

When a role grants `sessions:resume` on the repo, the runner adds a line to the end of each reply:

```markdown
<sub>To resume this session: `factory container resume https://<router>/s/k7m2q9`</sub>
```

The runner adds the line, not the agent, so it is always exact.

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
};

type ShellAccess = {
  /** What the CLI runs on the user's machine, with the terminal's input and output. */
  argv: string[];
  env?: Record<string, string>;
  /** When the instance may sleep again, unless the CLI asks again. */
  leaseUntil: number;
};

instances?(repo: string, container: string): Promise<Instance[]>;
/** Wakes the instance, keeps it awake until `leaseUntil`, and says how to connect. */
shell?(request: ShellRequest): Promise<ShellAccess>;
```

- The router checks the roles before it calls either method.
- The CLI calls `shell` again before `leaseUntil` for as long as the connection is open.
- On a provider without these methods, `ssh` and `resume` fail with a message that names the provider.
- `resume` calls `shell` with the agent's command for attaching to the session.

What `argv` runs, and what else it needs, is up to the provider:

| Provider | `argv` | Also needs |
| --- | --- | --- |
| Cloudflare | `wrangler containers ssh <instance id>` | `wrangler login`, and your public key in `cloudflare.Deployer`'s `authorizedKeys` |
| Railway | `railway ssh` | `railway login` |

On these providers, a role lets someone wake an instance and get the command. The connection also needs their access to the provider's account.

## Not in this plan

- An author selector, for the person who started a conversation.
- A relay through the router, which would let roles alone decide who connects.

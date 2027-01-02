# `@notation/factory-cloudflare`

Runs a Notation Factory hub on Cloudflare Workers, Durable Objects, KV, R2, Secrets Store, Artifacts, and Cloudflare Containers.

## Exports

| Symbol | Description |
| :--- | :--- |
| `Vault` | Account Secrets Store manager class with `provider` set to `"cloudflare"` |
| `CloudflareSecret` | Single `SecretsStoreSecret` declaration class inside a `Vault` |
| `Router` | Hub router Worker, KV namespace, R2 bucket, and Durable Objects class |
| `Deployer` | Outpost evaluator, Artifacts builder, and container host manager class |
| `Service` | A hub service that a Worker runs, which containers reach at `http://<name>.factory` |
| `OperatorAuth` | Cloudflare Access resource group class, currently unimplemented at runtime |

## `Vault`

```ts [factory.infra.ts]
const vault = new cloudflare.Vault("vault");
const secret = vault.secret({ id: "token", value: envSource.credentials.value });
```

Declares or shares the account-wide Cloudflare Secrets Store (`cloudflare/Vault`).

## `Router`

```ts [factory.infra.ts]
const router = new cloudflare.Router("router", { vault });
```

Takes `{ vault: Vault }` and automatically attaches `RouterSync` on deploy.

| Member | Role |
| :--- | :--- |
| `url` | Public `OutputRef<string>` URL of the deployed router Worker |
| `kv` | Hub KV namespace storing outpost and router config |
| `bucket` | Hub R2 bucket storing container worktree bundles and session archives |
| `worker` | Deployed router Cloudflare Worker resource |
| `store` | KV JSON group holding `RouterConfig` |
| `rootKey` | Vault secret holding the 32-byte root key |
| `syncKey` | Vault secret holding the 32-byte deploy sync key |
| `bind(secret, name?)` | Binds a `VaultSecret` onto the router Worker and returns its binding name |
| `channel(options)` | Attaches a connection's channel Worker as a router service binding |

The router Worker exports a `ServiceGateway` entrypoint, which each outpost Worker binds as `SERVICES`. The entrypoint forwards each request to `<name>.factory` to the binding `SERVICE_<name>`.

## `Deployer`

```ts [factory.infra.ts]
new cloudflare.Deployer("deployer", {
  router,
  vault,
  state: { name: "acme-factory-state", token: stateToken },
  accounts: [claudeAccount],
  secrets: [dbSecret],
  accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
  regions: ["WEUR"],
  sleepAfter: "10m",
  maxInstances: 5,
  authorizedKeys: [{ name: "alice", publicKey: "ssh-ed25519 AAAAC3Nza... alice@laptop" }],
});
```

| Option | Details |
| :--- | :--- |
| `router` | Required `cloudflare.Router` instance |
| `vault` | Required `cloudflare.Vault` instance |
| `state` | Required. The Notation state store that keeps the state of outposts, as `{ name, token }`, or `{ url, token }` for a store on another account. `token` is a vault secret. `sqlite()` from `@notation/core/config` keeps it in the deployer's own storage instead, for tests. See [State store](../core/cloudflare.md#state-store) |
| `accounts` | Optional `Account[]` array defaulting to `[]` |
| `secrets` | Optional `OutpostSecret[]` array defaulting to `[]`, must not collide on env name per repo |
| `accountId` | Optional Cloudflare account ID defaulting to `CLOUDFLARE_ACCOUNT_ID` |
| `regions` | Optional array from `ENAM`, `WNAM`, `EEUR`, `WEUR`, `APAC`, `SAM`, `ME`, `OC`, `AFR` |
| `sleepAfter` | Optional idle container duration matching `/^[1-9]\d*[smh]$/`, defaults to `"10m"` |
| `maxInstances` | Optional whole number, at least 1, defaults to `5`. Sets `max_instances` on each outpost container |
| `authorizedKeys` | Optional `{ name, publicKey }[]`. The SSH keys that may connect to outpost containers. Only `ssh-ed25519` keys are accepted. Written to each outpost container's `authorized_keys` in its `wrangler.json`, with `ssh.enabled`. Without keys, SSH is off |
| `sprites` | Optional `{ token, containers }`. Runs each `{ owner, repo, container }` in `containers` as a Fly.io Sprite. `token` is a vault secret with a Sprites token. See [Run containers on Fly.io](../core/cloudflare.md#run-containers-on-flyio) |

### Container access

The deployer implements `instances`, `shell` and `release`, which `factory container ssh` and `factory container resume` use.

- The deployer lists the instances that have taken a run from a record that each instance writes, since Durable Objects can't be listed.
- A shell or resume wakes the instance with the same credentials as a run, and restores its worktree. A lease keeps it awake for 5 minutes, and the CLI renews it while it is connected. An SSH connection alone doesn't keep a container awake.
- If the container already runs `maxInstances` instances, the command fails and says so.
- The CLI connects with `ssh`, whose ProxyCommand runs `cf containers ssh <Durable Object ID> --stdio`, or `wrangler containers ssh <Durable Object ID>` when `cf` isn't installed. It needs OpenSSH, `cf` or `wrangler` on the `PATH`, since `ssh` runs the ProxyCommand through the shell, a login to it with write access to the account's containers, and the person's public key in `authorizedKeys`.

A role lets someone wake an instance and get the command. To connect, they also need access to the Cloudflare account. Changing `authorizedKeys` rebuilds every outpost container.

## `Service`

```ts [factory.infra.ts]
new cloudflare.Service("drafts", { router, worker: drafts });
```

| Option | Details |
| :--- | :--- |
| `router` | Required `cloudflare.Router` instance |
| `worker` | Required Notation `worker()` whose default export handles the containers' requests. It must have `url: false`, and the type rejects a Worker with a URL |

Set `events: true` to have the router tell the service when a conversation ends. The Worker then gets the key that signs the events as `FACTORY_EVENTS_KEY`.

The id is the service's name, which must pass `isServiceName`. The constructor throws on an invalid name. A second `cloudflare.Service` with the same name fails, since Notation refuses a duplicate group id (`Duplicate cloudflare/Service id`). See [Services](../authoring/services.md).

## `OperatorAuth` status

`new cloudflare.OperatorAuth(id, { router, emails })` declares Cloudflare Access configuration, but its Access operations in `packages/cloudflare/lib/access.ts` throw `"not implemented"` and the core router currently rejects non-GitHub operator sign-in with HTTP 501. Use `github.OperatorAuth` instead.

## Environment variables

::table{stack=false}

| Variable | Required by |
| :--- | :--- |
| `CLOUDFLARE_ACCOUNT_ID` | `Deployer` when `accountId` option is omitted |
| `CLOUDFLARE_API_TOKEN` | Artifacts namespace and outpost Worker cleanup |

::

`CLOUDFLARE_API_TOKEN` requires `Artifacts Edit`, `Workers Scripts Edit`, and `Containers Edit` permissions.

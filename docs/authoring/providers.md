# Hub Providers

A hub provider implements `Vault`, `Router`, and `Deployer` from `@notation/factory`. It connects Notation Factory's portable router and deployer cores to a hosting platform's compute, storage, and secret store.

```mermaid [Hub provider architecture]
flowchart LR
  CoreRouter["@notation/factory/router handle()"] --> Store["Provider RouterStore"]
  Store --> Secrets["Vault secrets & rootKey"]
  Store --> Channels["ChannelWorker RPC"]
  Store --> DeployerSvc["Deployer RPC"]
  CoreDeployer["@notation/factory/deployer deploy()"] --> Isolate["Sandboxed evaluator"]
  DeployerSvc --> Runner["Outpost container runtime"]
```

## Implementing `Vault`

`Vault` in `contracts/vault.ts` creates write-only credential entries scoped to the hub's secret store and returns opaque `VaultSecret` groups:

| Member | Responsibility |
| :--- | :--- |
| `provider` | Provider identifier string matched by `Router` and `Deployer` |
| `secret` | Accepts `VaultSecretOptions` with `id` and `value`, returning a `VaultSecret` |

Both `Router` and `Deployer` should verify that passed secrets belong to a matching vault instance using a type guard such as `assertCloudflareSecret` before binding them.

## Implementing `Router`

A `Router` group exposes platform storage and worker bindings to connection and code host plugins while delegating HTTP routing to `handle` in `@notation/factory/router`:

| Member | Purpose |
| :--- | :--- |
| `url` | `OutputRef<string>` resolving to the deployed router origin |
| `store` | `RouterConfigStore` collecting `connections`, `codeHost`, and `operators` entries |
| `vault` | The provider `Vault` passed in constructor options |
| `rootKey` | `VaultSecret` wrapping a 32-byte `RandomKey`, bound as `FACTORY_ROOT_KEY` |
| `codeHost` | Mutable slot set by the hub's `CodeHost` constructor; throws if declared twice |
| `bind` | Binds a `VaultSecret` to the router runtime and returns its binding name |
| `channel` | Deploys a `ChannelModule` with bound `secrets` and `values` and updates `connections` |

When `bind` omits a custom `name`, derive the binding name with `bindingName` from `@notation/factory`.

To configure webhooks and redeploy repositories on `notation deploy`, declare a 32-byte `RecordedKey` bound as `FACTORY_SYNC_KEY`.

Pair that key with a `RouterSync` resource wired to `this.url` and `syncKey.outputRef("Value")`.

In the router's HTTP entrypoint, build a `RouterStore` adapter for `@notation/factory/router`:

| Property | Purpose |
| :--- | :--- |
| `inbox` | `Inbox` instance deduplicating deliveries, advancing them asynchronously, recording heartbeats, and supporting replay |
| `deploys` | `DeployLog` persisting latest deploy statuses and container build states |
| `rootKey` | Async getter returning the bound `FACTORY_ROOT_KEY` value |
| `syncKey` | Optional async getter returning the bound `FACTORY_SYNC_KEY` value |
| `channel` | Lookup returning a `RemoteChannel` for a connection's channel binding |
| `deployer` | Optional `RemoteDeployer` RPC client for deploys, worktrees, and runs |

The inbox calls `advance(record, store)` from an alarm or a queue. It keeps seen delivery IDs and failed deliveries for `KEEP_DELIVERY_MS`.

The inbox also records heartbeats:

1. Store what `heartbeatWatch` returns for each heartbeat, separately from the record.
2. Call `watch(record, watches, store)` within `LOST_AFTER_MS` of each heartbeat. It marks runs lost if their heartbeats have stopped.
3. If `watch` returns `lost: true`, list the delivery as failed again.

`advance` and `watch` wait on the deployer and the channels, and a restart can save the record during that wait. Combine the two copies with `mergeRecord` before saving.

## Implementing `Deployer`

`Deployer` owns outpost evaluation, container provisioning, image builds, and runtime secret injection.

Call `deploy` and `worktree` from `@notation/factory/deployer` with a `DeployerContext` adapter.

The context's `evaluate` handler executes ES module maps in an isolate with outbound networking disabled, such as `globalOutbound: null` on Cloudflare.

Bind platform secrets and runner endpoints before starting each container, without exposing `Connection` credentials:

| Binding | Value |
| :--- | :--- |
| `FACTORY_ROOT_KEY` | Value from `router.rootKey` |
| `FACTORY_MODULES_URL` | Base URL serving `code-host.ts` and runtime modules |
| `FACTORY_STATE_URL` | Persistent state endpoint scoped per container ID |

If the provider has hub services, make `<name>.factory` reach each service from the container, as [Services](./services.md#services-on-other-providers) describes.

Also inject every `Account` secret under its declared variable name, plus matching `OutpostSecret` entries filtered with `allowsRepo`. Start a run by posting its signed `Run` payload to the container.

### Container access

A deployer can implement three optional methods on `RemoteDeployer`, for `factory container ssh` and `factory container resume`. The router checks the person's roles before it calls them. On a deployer without them, the router answers 501.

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
  /** For `resume`: restores this session's transcript, and holds the worktree. */
  session?: { conversation: string; agent: { id: string; runtime: string } & Record<string, unknown>; runtimeSession: string };
  /** The lease that an earlier answer gave, which this request renews. */
  lease?: string;
  /** What a run in the instance would get. */
  runtimes: string[];
  files: Record<string, string | Record<string, unknown>>;
  cloneToken: string;
  tokens: { policy: string; repo: string; token: string }[];
};

type ShellAccess = {
  /** What the CLI runs on the user's machine, attached to the terminal. */
  argv: string[];
  env?: Record<string, string>;
  lease: string;
  /** How long the lease keeps the instance awake, in ms from when the CLI gets the answer. */
  leaseMs: number;
  notes?: string[];
};

/** The instance refused the connection. The router answers with `refused` as the status. */
type ShellRefusal = { refused: 409 | 422; error: string };

instances?(repo: string, container: string): Promise<Instance[]>;
shell?(request: ShellRequest): Promise<ShellAccess | ShellRefusal | "lapsed">;
release?(request: ReleaseRequest): Promise<void>;
```

- `instances` lists the instances that have taken a run, and whether each one runs now.
- `shell` wakes the instance with the same credentials as a run, restores its worktree, keeps it awake for `leaseMs`, and says how to connect. `leaseMs` is a duration, so the CLI's clock doesn't have to agree with yours. The router adds the container's runtimes and files, a clone token and the policy tokens, and for a resume, the session's agent config and the runtime's session ID. Resolve to `"lapsed"` for a renewal of a lease that the instance no longer has, and the router answers 410, so the CLI ends the connection. Resolve to a `ShellRefusal` when the runner refuses the attach with 409, because a run or another session uses the worktree, or 422, because the runtime has no interactive interface. Throw an error with a message for the person, such as when the container has no free instance.
- `release` ends a lease when the CLI disconnects. For a resume, save the worktree and the transcript first.

The runner does the work inside the container. Post an `Attach` to the runner's `POST /attach`, with `renew: true` for a renewal, and a `Release` to `POST /release`, and keep the container awake while `GET /status` answers `leases` above 0. See [Container Access](../internals/container-access.md).

The router marks a run lost if it gets no heartbeat for 5 minutes, counting from the first heartbeat. If your deployer holds a run while its container starts, post a heartbeat to `run.reply.heartbeat` when you take the run, and then every minute until the runner has it. If you can't deliver the run, send the failure reply with `done: true`.

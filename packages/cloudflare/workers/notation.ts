import { EventEmitter } from "node:events";
import { createWorkflowRouter, workflow } from "@notation/durable";
import { createSqliteDb } from "@notation/durable/cloudflare";
import { connectRemoteRuntime, type RemoteSocket } from "@notation/durable/remote";
import { createExecutionObserver, ExecutionDispatcher, type Runtime, WorkflowRunner } from "@notation/durable/runtime";
import { SqliteRuntime } from "@notation/durable/sqlite";
import type { ResourceRegistry } from "@notation/reconciler";
import { deploy, destroy, DurableStateBackend, keepDeploymentHold } from "@notation/reconciler/durable";
import { type BaseResource, collectResourceGraph } from "@notation/resource";

/** Where a deployment's state is kept. It's either a Notation state store, or the storage of the Durable Object that deploys. */
export type StateStore = { url: string; token: string } | { storage: Parameters<typeof createSqliteDb>[0] };

// The engine's own logs are only useful for debugging the engine. `reconcile`
// throws the error of a failed run, so it isn't lost.
const silent = () => {};
const logger = {
  trace: silent, debug: silent, info: silent, warn: silent, error: silent, fatal: silent,
  child: () => logger,
} as unknown as ConstructorParameters<typeof WorkflowRunner>[1]["logger"];

// The `WebSocket` constructor in Workers can't send headers, and the state
// store needs an authorization header. So this opens the WebSocket with `fetch`.
const connect = async (url: string, headers: Record<string, string>) => {
  const response = (await fetch(url.replace(/^ws/, "http"), { headers: { ...headers, upgrade: "websocket" } })) as Response & {
    webSocket?: RemoteSocket & { accept(): void };
  };
  if (!response.webSocket) throw new Error(`The state store refused the connection with status ${response.status}.`);
  response.webSocket.accept();
  return response.webSocket;
};

const openRuntime = async (store: StateStore, deploymentId: string): Promise<{ runtime: Runtime; close(): void }> => {
  if ("storage" in store) return { runtime: new SqliteRuntime(createSqliteDb(store.storage)), close: silent };
  const url = new URL(encodeURIComponent(deploymentId), store.url).href;
  const runtime = await connectRemoteRuntime({ url, token: store.token, connect });
  return { runtime, close: () => runtime.close() };
};

/**
 * Makes the deployment `deploymentId` match the resources that `declare`
 * creates, or deletes all of its resources if there's no `declare`.
 * `@notation/core` does this on Node, and has no equivalent for Workers.
 *
 * Only one call at a time can change a deployment. If a call is cut off, the
 * next one waits up to 20 seconds for the first one's hold on the deployment
 * to expire, and then continues from the saved state.
 */
export const reconcile = async (
  store: StateStore,
  deploymentId: string,
  registry: ResourceRegistry,
  declare?: () => void,
) => {
  // Notation generates resource names from the scope. These values have no
  // effect, since Factory names its resources itself.
  const scope = { app: "factory", stage: "outpost" };
  const { resources } = await collectResourceGraph(declare ?? silent, { scope });
  const { runtime, close } = await openRuntime(store, deploymentId);
  const executionId = crypto.randomUUID();
  const lease = keepDeploymentHold({
    storeClient: runtime.stores,
    clock: runtime.clock,
    deploymentId,
    executionId,
    duration: 20_000,
    renewInterval: 5_000,
  });
  const options = {
    executionId,
    resources: resources as BaseResource[],
    state: new DurableStateBackend(runtime.stores, deploymentId),
    lease,
    registry,
    concurrency: 4,
    // Nobody can answer a question here. The outpost's config decides which
    // containers exist, so a deploy deletes the others.
    approval: "all" as const,
  };
  const runner = new WorkflowRunner(runtime, {
    logger,
    router: createWorkflowRouter({
      deploy: workflow(async function* (step) {
        yield* deploy(step, { ...options, ...scope, driftDetection: true });
      }),
      destroy: workflow(async function* (step) {
        yield* destroy(step, options);
      }),
    }),
  });
  const ended = new EventEmitter();
  // Durable parks a run that doesn't repeat its recorded steps when it
  // resumes. A parked run never ends, so this stops the wait for it.
  const diverged = new AbortController();
  const dispatcher = new ExecutionDispatcher(runtime, {
    logger,
    filter: { executionIds: [executionId] },
    invoker: {
      workflowEndEmitter: ended,
      deliver: async (event, delivery) => {
        const outcome = await runner.run(event, { ...delivery, logger });
        if (outcome.status === "diverged") {
          diverged.abort(new Error(`Notation's run stopped, because it didn't repeat its recorded steps when it resumed: ${outcome.message}`));
        }
        return outcome;
      },
    },
  });
  try {
    await runtime.executions.admit({
      executionId,
      workflowId: declare ? "deploy" : "destroy",
      params: { deploymentId },
      context: new Map(),
    });
    dispatcher.start();
    // `ended` fires when the run ends, so the poll is only a fallback. The
    // interval is long because each poll is a request to the state store.
    const observer = createExecutionObserver(runtime.executions, { notifier: ended, pollInterval: 5_000 });
    const outcome = await observer.wait(executionId, { signal: diverged.signal });
    if (outcome?.status === "failed") throw outcome.error;
    if (outcome?.status !== "completed") throw new Error(`Notation's run ended as ${outcome?.status ?? "unknown"}.`);
  } finally {
    await dispatcher.stop();
    await lease.stop();
    close();
  }
};

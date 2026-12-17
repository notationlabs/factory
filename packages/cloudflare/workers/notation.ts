import { EventEmitter } from "node:events";
import { createWorkflowRouter, workflow } from "@notation/durable";
import { createSqliteDb } from "@notation/durable/cloudflare";
import { connectRemoteRuntime, type RemoteSocket } from "@notation/durable/remote";
import { createExecutionObserver, ExecutionDispatcher, type Runtime, WorkflowRunner } from "@notation/durable/runtime";
import { SqliteRuntime } from "@notation/durable/sqlite";
import type { ResourceRegistry } from "@notation/reconciler";
import { deploy, destroy, DurableStateBackend, keepDeploymentHold } from "@notation/reconciler/durable";
import { type BaseResource, collectResourceGraph } from "@notation/resource";

/** Where a deployment's state is kept: a Notation state store, or the storage of the Durable Object that deploys. */
export type StateStore = { url: string; token: string } | { storage: Parameters<typeof createSqliteDb>[0] };

// The engine's own logs are debug output. The caller logs the error of a failed run.
const silent = () => {};
const logger = {
  trace: silent, debug: silent, info: silent, warn: silent, error: silent, fatal: silent,
  child: () => logger,
} as unknown as ConstructorParameters<typeof WorkflowRunner>[1]["logger"];

/** Workers open a WebSocket with `fetch`, since their `WebSocket` can't send headers. */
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
 * Each call is a new execution. If a call is cut off, the next one picks up
 * from the resources' state once the hold of the first has expired.
 */
export const reconcile = async (
  store: StateStore,
  deploymentId: string,
  registry: ResourceRegistry,
  declare?: () => void,
) => {
  // Only generated names use the scope, and Factory names its resources itself.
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
  const dispatcher = new ExecutionDispatcher(runtime, {
    logger,
    filter: { executionIds: [executionId] },
    invoker: { workflowEndEmitter: ended, deliver: (event, delivery) => runner.run(event, { ...delivery, logger }) },
  });
  try {
    await runtime.executions.admit({
      executionId,
      workflowId: declare ? "deploy" : "destroy",
      params: { deploymentId },
      context: new Map(),
    });
    dispatcher.start();
    // `ended` fires when the run ends, so the poll is only a fallback. Each poll is a request to the store.
    const observer = createExecutionObserver(runtime.executions, { notifier: ended, pollInterval: 5_000 });
    const outcome = await observer.wait(executionId);
    if (outcome?.status === "failed") throw outcome.error;
    if (outcome?.status !== "completed") throw new Error(`Notation's run ended as ${outcome?.status ?? "unknown"}.`);
  } finally {
    await dispatcher.stop();
    await lease.stop();
    close();
  }
};

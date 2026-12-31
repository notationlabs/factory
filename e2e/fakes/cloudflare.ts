import { allowsState, instanceName, jobInstance } from "../../packages/cloudflare/workers/outpost-api.ts";
import { noteRun } from "../../packages/cloudflare/workers/services.ts";
import { jobQueue } from "./jobs.ts";
import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { deploy, type DeployerContext, evaluateOutpost, jobSnapshot, type Program, replayJob, savedJobProgram, worktree } from "@notation/factory/deployer";
import {
  advance,
  type DeliveryRecord,
  handle,
  heartbeatWatch,
  nextTry,
  type OutpostConfig,
  type RemoteChannel,
  type RemoteService,
  type RouterConfig,
  type RouterStore,
  type Run,
  type Watch,
} from "@notation/factory/router";

const packages = (path: string) => fileURLToPath(new URL(`../../packages/${path}`, import.meta.url));

/** The hub's runner modules that containers fetch, by path. */
const MODULES: Record<string, string> = {
  "runtimes/claude.ts": packages("claude/runtime/runner.ts"),
  "code-host.ts": packages("github/runner/index.ts"),
};

/** Runs a deployer's program in a worker thread. Unlike Cloudflare's Worker Loader, it doesn't cut the program off from the network. */
const evaluate = ({ main, modules, input }: Program) =>
  new Promise<unknown>((resolve, reject) => {
    const isolate = new Worker(new URL("./isolate.ts", import.meta.url), { workerData: { main, modules, input } });
    isolate.once("message", (result: string) => resolve(JSON.parse(result)));
    isolate.once("error", reject);
  });

type HubOptions = {
  config: Partial<RouterConfig>;
  rootKey: string;
  /** The channels, by the binding that the config names them by. */
  channels: Record<string, RemoteChannel>;
  /** The services that get events, by the binding that the config names them by. */
  services: Record<string, RemoteService>;
  /** The environment of the container's runner. */
  container: Record<string, string>;
  runnerPort: number;
};

/**
 * A hub on a fake Cloudflare: the router, the deployer and one outpost
 * container. The router's storage and queues are in memory. The container is
 * a process on this machine that runs the real runner, and the server also
 * answers what the outpost Worker answers for it.
 */
export class FakeCloudflare {
  readonly outposts = new Map<string, { config: OutpostConfig; files: Record<string, string> }>();
  /** Each delivery that the inbox saved. */
  readonly deliveries = new Map<string, DeliveryRecord>();
  /** What the inbox threw while it worked on a delivery. */
  readonly errors: unknown[] = [];
  /** The runs that the runner got. It stands for the instances of every container. */
  readonly runs: Run[] = [];
  readonly #queue = jobQueue(() => this.#store(), this.errors);
  readonly #watches = new Map<string, Watch>();
  readonly #state = new Map<string, Buffer>();
  readonly #options: HubOptions;
  readonly #server: Server;
  #runner?: ChildProcess;

  constructor(options: HubOptions) {
    this.#options = options;
    this.#server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const answer = await this.#answer(
        new Request(new URL(request.url!, this.url), {
          method: request.method,
          headers: Object.entries(request.headersDistinct).flatMap(([name, values]) => values!.map((value) => [name, value] as [string, string])),
          ...(chunks.length && { body: Buffer.concat(chunks) }),
        }),
      ).catch((error: unknown) => (this.errors.push(error), new Response(String(error), { status: 500 })));
      response.writeHead(answer.status, Object.fromEntries(answer.headers));
      response.end(Buffer.from(await answer.arrayBuffer()));
    });
  }

  get url() {
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }

  async start() {
    await new Promise<void>((resolve) => this.#server.listen(0, "127.0.0.1", resolve));
    const runner = spawn(process.execPath, [packages("factory/runner/index.ts")], {
      env: {
        ...process.env,
        ...this.#options.container,
        FACTORY_RUNNER_PORT: String(this.#options.runnerPort),
        FACTORY_STATE_URL: `${this.url}/container/state`,
        FACTORY_MODULES_URL: `${this.url}/container/modules`,
      },
      stdio: ["ignore", "pipe", "inherit"],
    });
    this.#runner = runner;
    await new Promise<void>((resolve, reject) => {
      runner.stdout.on("data", (chunk) => String(chunk).includes("listening") && resolve());
      runner.once("exit", (code) => reject(new Error(`The runner exited with code ${code}.`)));
    });
  }

  stop() {
    this.#runner?.kill();
    this.#server.close();
  }

  /** Whether the instance of one of the runs may use `key`. The fake has the same runner for all instances, so it can't tell which one asks. */
  #allows(key: string, method: string) {
    return this.runs.some((run) =>
      allowsState(key, method, run.job ? jobInstance(run.id) : instanceName(run), { idFromName: (name) => name }, {
        previous: run.job?.resume?.run,
        runs: run.job ? {} : noteRun({}, run),
      }),
    );
  }

  async #answer(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith("/container/")) return handle(request, this.#store());
    const module = MODULES[pathname.slice("/container/modules/".length)];
    if (module) return new Response(readFileSync(module));
    if (!this.#allows(pathname.slice("/container/state/".length), request.method)) throw new Error(`No run may ${request.method} ${pathname}.`);
    if (request.method === "PUT") {
      this.#state.set(pathname, Buffer.from(await request.arrayBuffer()));
      return new Response(null, { status: 204 });
    }
    const object = this.#state.get(pathname);
    return object ? new Response(new Uint8Array(object)) : new Response("not found", { status: 404 });
  }

  /** Dispatches a saved delivery, and tries again while anything is left to try, as the inbox's alarm does. */
  async #work(record: DeliveryRecord) {
    try {
      while (nextTry(record, Date.now()) !== undefined) {
        const next = await advance(record, this.#store());
        if (next !== undefined) await new Promise((resolve) => setTimeout(resolve, Math.max(0, next - Date.now())).unref());
      }
    } catch (error) {
      this.errors.push(error);
    }
  }

  #store(): RouterStore {
    const { config, rootKey, channels, services, runnerPort } = this.#options;
    const context: DeployerContext = {
      evaluate,
      putOutpost: async (repo, outpost, files) => {
        this.outposts.set(repo, { config: outpost, files });
        return [];
      },
      getFiles: async (repo) => this.outposts.get(repo)?.files,
      deleteOutpost: async (repo) => void this.outposts.delete(repo),
    };
    return {
      config,
      rootKey: async () => rootKey,
      channel: (binding) => channels[binding],
      service: ({ binding }) => services[binding],
      outpost: async (repo) => this.outposts.get(repo)?.config,
      deployer: {
        deploy: (repo, source) => deploy(repo, source, context),
        evaluate: (repo, files) => evaluateOutpost(repo, files, context),
        remove: context.deleteOutpost,
        worktree: (repo, trigger, payload) => worktree(repo, trigger, payload, context),
        jobSnapshot: (repo) => jobSnapshot(repo, context),
        savedJobProgram: async (...workflow) => savedJobProgram(...workflow),
        replay: (program, input) => replayJob(program, input, context),
        run: async (run) => {
          const response = await fetch(`http://127.0.0.1:${runnerPort}/runs`, { method: "POST", body: JSON.stringify(run) });
          if (!response.ok) throw new Error(`The runner answered ${response.status}: ${await response.text()}`);
          this.runs.push(run);
          return "queued";
        },
      },
      jobs: {
        usage: (runtime) => this.#queue().usage(runtime),
        enqueue: (job) => this.#queue().enqueue(job),
        signal: (_repo, run, event) => this.#queue().signal(run, event),
        pause: (_repo, request) => this.#queue().pause(request),
      },
      inbox: {
        receive: async (record) => {
          const key = `${record.connection}/${record.id}`;
          if (this.deliveries.has(key)) return false;
          this.deliveries.set(key, record);
          void this.#work(record);
          return true;
        },
        heartbeat: async (connection, id, run, beat) => {
          const { result, watch } = heartbeatWatch(this.deliveries.get(`${connection}/${id}`), run, this.#watches.get(run), beat, Date.now());
          if (watch) this.#watches.set(run, watch);
          return result;
        },
        record: async (connection, id) => this.deliveries.get(`${connection}/${id}`),
        failed: async () => [],
        replay: async () => false,
        restart: async () => false,
      },
    };
  }
}

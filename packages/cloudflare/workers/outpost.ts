import { Container } from "@cloudflare/containers";
import type { Attach, AttachResult, Heartbeat, HeartbeatResult, Relay, RelayResult, Run } from "@notation/factory/router";
import runner from "factory:runner";
import {
  allowsState,
  CAPACITY_RETRY_S,
  CAPACITY_WAIT_MS,
  capacityFailure,
  capacityNotice,
  type DeployerService,
  handoffRun,
  imageFailure,
  instanceName,
  instanceWorktree,
  isCapacityError,
  jobInstance,
  LEASE_MS,
  mustWait,
  OUTPOST_HEADERS,
  type OutpostInstances,
  type OutpostRelease,
  type OutpostShell,
  type OutpostShellResult,
  shellCapacityFailure,
  STATE_INSTANCE,
  type StateRecords,
  WaitingForImage,
  within,
} from "./outpost-api.ts";
import { type RunnerCredentials, SpriteCapacityError, SpriteMachine, type SpriteSize } from "./sprite-machine.ts";
import { MACHINE_HEADER, MACHINE_LENGTH_HEADER } from "./sprite-supervisor.ts";
import { fromSender, noteRun, type RunConversations, runningConversation, SERVICE_SUFFIX } from "./services.ts";
import type { Fetcher } from "./types.ts";

// Outbound interception calls the handlers through this entrypoint.
export { ContainerProxy } from "@cloudflare/containers";

type Env = {
  OUTPOSTS: DurableObjectNamespace;
  DEPLOYER: DeployerService;
  /** The router's `ServiceGateway` entrypoint, which forwards requests to the hub's services. */
  SERVICES: Fetcher;
  /** This Worker's name, which the deployer signs runs for. */
  WORKER_NAME: string;
  /** The repo whose container this Worker runs, which services get as the sender. */
  REPO: string;
  /** The container's id in the repo's outpost config. */
  CONTAINER: string;
  RUNTIMES: string[];
  /** How long the container stays up with no run in progress, such as `"10m"`. */
  SLEEP_AFTER: string;
  /** The Worker's `max_instances`, as a string. */
  MAX_INSTANCES: string;
  /** The size of the container's Sprite, if it runs on Fly.io instead of Cloudflare. */
  SPRITE?: SpriteSize;
};

type DurableObjectId = { toString(): string };

type DurableObjectNamespace = {
  idFromName(name: string): DurableObjectId;
  idFromString(id: string): DurableObjectId;
  get(id: DurableObjectId): Pick<OutpostContainer, "run" | "previousRun" | "takePlace" | "leavePlace" | "ownsMachine" | "startMachine" | "endMachine" | "stateRecords" | "conversation" | "noteInstance" | "instances" | "running" | "shell" | "release">;
};

/** A run that waits for its container. `since` is when the Worker took it, and `noticed` whether it posted a waiting message. */
type PendingRun = { run: Run; since: number; noticed?: boolean };

/** How old a signed run may be. */
const RUN_MAX_AGE_MS = 5 * 60 * 1000;

/** How often the Worker posts a heartbeat for each run that it holds while it starts a run's container. */
const HEARTBEAT_MS = 60 * 1000;

/** How long a heartbeat may take before the Worker gives up on it and tries again with the next one. */
const HEARTBEAT_TIMEOUT_MS = 10 * 1000;

/** How long the runner may take to answer a run's handoff. A runner that works answers 202 at once. */
const HANDOFF_TIMEOUT_MS = 60 * 1000;

/** The prefix of each run that the Durable Object holds but hasn't handed to the runner, as a `Run` under `pending/<run id>`. */
const PENDING = "pending/";

/** The key of the conversations of the runs and resumed sessions that the Durable Object took, as `RunConversations`. */
const CONVERSATIONS = "conversations";

/** The key of the instance name that the last connection asked for. */
const NAME = "name";

/** The prefix of each instance that the `STATE_INSTANCE` object has a record of, as `{ id, at }` under `instance/<name>`. */
const INSTANCES = "instance/";

/** How long the `STATE_INSTANCE` object keeps the record of an instance that no run or connection uses. */
const INSTANCE_RECORD_MS = 30 * 24 * 60 * 60 * 1000;

/** The prefix of each instance that the `STATE_INSTANCE` object counts towards `MAX_INSTANCES`, as the time it was last seen. Only Sprites need it. */
const PLACES = "place/";

/** How long an instance keeps its place without being seen. Its Sprite can take `SPRITE_START_TIMEOUT_MS` to start before the first check. */
const PLACE_MS = 15 * 60 * 1000;

/** The key of this Worker's own URL, which a Sprite sends its requests to. */
const ORIGIN = "origin";

/** How long a Sprite may take to start. The first start of an image pulls it, which Fly.io says can take minutes. An alarm may run for 15 minutes. */
const SPRITE_START_TIMEOUT_MS = 10 * 60 * 1000;

/** The key that says that a call of `checkSprite` is scheduled. */
const CHECKING = "checking";

/** How often the instance checks whether its Sprite still has work. */
const CHECK_S = 60;

/** The port that the runner listens on. */
const RUNNER_PORT = 8080;

/** How long a container may take to start. The first start of an image pulls it. */
const START_TIMEOUT_MS = 5 * 60 * 1000;

/** The host that a container's runner reaches its state store at. */
const STATE_HOST = "state.factory";

/** The host that a container's entrypoint fetches the runner from, and the runner its plugins' runner modules. */
const RUNNER_HOST = "runner.factory";

/** Where the entrypoint writes the runner, which bun runs as it is. */
const RUNNER_FILE = "/tmp/factory-runner.ts";

/**
 * The runner's OOM score adjustment. Only root can lower a score, so the
 * entrypoint sets it before it becomes `factory`. The processes the runner
 * starts inherit it, and the runner raises the agents' processes to 0.
 */
const RUNNER_OOM_SCORE_ADJ = -900;

/**
 * The container's entrypoint, which the image starts as root. It lowers its
 * OOM score and becomes `factory`, then fetches the runner and runs it in
 * the same process. It carries on at the default score if the kernel
 * refuses the lower one. Claude Code refuses to skip permissions as root,
 * so the entrypoint stops if it can't become `factory`.
 */
const ENTRYPOINT = `
if (process.getuid() === 0) {
  try {
    (await import("node:fs")).writeFileSync("/proc/self/oom_score_adj", "${RUNNER_OOM_SCORE_ADJ}");
  } catch {}
  process.initgroups("factory", "factory");
  process.setgid("factory");
  process.setuid("factory");
}
await Bun.write(${JSON.stringify(RUNNER_FILE)}, await fetch("http://${RUNNER_HOST}/runner.ts"));
await import(${JSON.stringify(RUNNER_FILE)});
`;

/**
 * Serves the runner at `/runner.ts`, so an image needs only bun to run it,
 * and the hub's runner modules, which the deployer has, at their paths.
 */
const runnerSource = async (request: Request, env: Env) => {
  const path = new URL(request.url).pathname.slice(1);
  if (path === "credential" && request.method === "POST") {
    const { status, value } = await env.DEPLOYER.credential(await request.json());
    return new Response(value ?? null, { status, headers: { "cache-control": "no-store" } });
  }
  const source = path === "runner.ts" ? runner : await env.DEPLOYER.runnerModule(path);
  if (source === null) return new Response("not found", { status: 404 });
  return new Response(source, { headers: { "content-type": "text/typescript" } });
};

/** The records of the container's Durable Object that `allowsState` needs for `key`. */
const recordsFor = async (key: string, method: string, env: Env, containerId: string): Promise<StateRecords> => {
  const instance = env.OUTPOSTS.get(env.OUTPOSTS.idFromString(containerId));
  if (key.startsWith("jobs/")) return method === "GET" ? { previous: await instance.previousRun() } : {};
  // The key of a branch worktree names its instance.
  if (key.startsWith("worktrees/")) return {};
  try {
    return await instance.stateRecords();
  } catch (error) {
    // After a deploy, an object keeps its old code while its container runs, though this function is already new.
    // Before version 0.24, an object could only name the conversation of its run in progress.
    if (!message(error).includes("does not implement")) throw error;
    const conversation = await instance.conversation();
    return conversation ? { runs: { current: { conversation, at: Date.now() } } } : {};
  }
};

/**
 * A container's state store: `GET` and `PUT` of objects, which the deployer
 * keeps under the id of the Worker's `STATE_INSTANCE`, so that they outlive
 * the container's `/data`. `allowsState` says which of them it may use.
 */
const stateStore = async (request: Request, env: Env, { containerId }: { containerId: string }) => {
  const namespace = env.OUTPOSTS.idFromName(STATE_INSTANCE).toString();
  const key = new URL(request.url).pathname.slice(1);
  if (!/^[\w.%/-]+$/.test(key) || key.split("/").some((part) => part === "" || part === "." || part === "..")) {
    return new Response("not a key", { status: 400 });
  }
  const records = await recordsFor(key, request.method, env, containerId);
  if (!allowsState(key, request.method, containerId, env.OUTPOSTS, records)) return new Response("forbidden", { status: 403 });
  if (request.method === "GET") {
    const found = await env.DEPLOYER.getState(namespace, key);
    return found ? new Response(found) : new Response("not found", { status: 404 });
  }
  if (request.method === "PUT") {
    const length = Number(request.headers.get("content-length"));
    if (!Number.isInteger(length)) return new Response("needs content-length", { status: 411 });
    await env.DEPLOYER.putState(namespace, key, request.body, length);
    return new Response(null, { status: 204 });
  }
  return new Response("method not allowed", { status: 405 });
};

/** The milliseconds of a `SLEEP_AFTER`, which the deployer has checked. */
const milliseconds = (duration: string) => Number.parseInt(duration, 10) * { s: 1000, m: 60_000, h: 3_600_000 }[duration.at(-1) as "s" | "m" | "h"];

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Forwards a container's request to `<name>.factory` to the router, with the repo, the container and the conversation that sent it. */
const service = async (request: Request, env: Env, { containerId }: { containerId: string }) => {
  const conversation = await env.OUTPOSTS.get(env.OUTPOSTS.idFromString(containerId))
    .conversation()
    .catch((error: unknown) => void console.error(JSON.stringify({ container: containerId, conversation: "unknown", error: message(error) })));
  return env.SERVICES.fetch(fromSender(request, env.REPO, env.CONTAINER, conversation));
};

/**
 * Posts `text` to the run's conversation, through the router, in place of
 * the message the router posted while the run waited, if there is one.
 * With `done`, it's the run's last reply. Returns the message it posted, if
 * the channel names it.
 */
const relay = async (run: Run, text: string, done = false) => {
  const body: Relay = {
    ticket: run.reply.ticket,
    signature: run.reply.signature,
    text,
    ...(run.reply.message && { message: run.reply.message }),
    ...(done && { done }),
  };
  const response = await fetch(run.reply.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    console.error(JSON.stringify({ run: run.id, relay: response.status, error: await response.text() }));
    return undefined;
  }
  return ((await response.json()) as RelayResult).message;
};

/**
 * Posts a heartbeat for a run that the Worker hasn't handed to the runner
 * yet, so that the router can mark the run lost if the Worker stops
 * delivering it. Resolves to `lost` if the router marked the run lost, and
 * to `retry` if the router couldn't be reached or failed. The runner's
 * `postHeartbeat` posts the same body and reads the answer the same way.
 */
const heartbeat = async (run: Run): Promise<"ok" | "lost" | "retry"> => {
  if (!run.reply.heartbeat) return "ok";
  const posted = run.reply.message;
  const body: Heartbeat = { ticket: run.reply.ticket, signature: run.reply.signature, ...(posted && { message: posted }) };
  try {
    const response = await fetch(run.reply.heartbeat, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(HEARTBEAT_TIMEOUT_MS),
    });
    if (!response.ok) {
      console.error(JSON.stringify({ run: run.id, heartbeat: response.status, error: await response.text() }));
      if (run.job && response.status === 401) return "lost";
      return response.status < 500 ? "ok" : "retry";
    }
    return ((await response.json().catch(() => ({}))) as Partial<HeartbeatResult>).lost ? "lost" : "ok";
  } catch (error) {
    console.error(JSON.stringify({ run: run.id, heartbeat: "failed", error: message(error) }));
    return "retry";
  }
};

/**
 * The outpost container, which this Worker's image runs. Each worktree has
 * its own, named by `instanceName`. The runner in the container queues the
 * runs it's given. The container sleeps once it's idle for `SLEEP_AFTER`.
 */
export class OutpostContainer extends Container<Env> {
  defaultPort = RUNNER_PORT;
  entrypoint = ["bun", "-e", ENTRYPOINT];
  /** Runs the container while `onSprite` says so. */
  private sprite: SpriteMachine;

  constructor(ctx: ConstructorParameters<typeof Container>[0], env: Env) {
    super(ctx, env);
    // The base class reads `sleepAfter` after a microtask, so this value
    // applies to the first activity timeout too.
    this.sleepAfter = env.SLEEP_AFTER;
    this.sprite = new SpriteMachine({
      storage: this.ctx.storage as ConstructorParameters<typeof SpriteMachine>[0]["storage"],
      id: this.ctx.id.toString(),
      takePlace: async () => {
        if (!(await this.registry().takePlace(this.ctx.id.toString()))) throw new SpriteCapacityError(`${env.MAX_INSTANCES} instances already run.`);
      },
      leavePlace: () => this.registry().leavePlace(this.ctx.id.toString()),
      access: () => env.DEPLOYER.sprites(),
      image: () => env.DEPLOYER.spriteImage(env.WORKER_NAME),
      entrypoint: ENTRYPOINT,
      size: env.SPRITE,
      sleepAfterMs: milliseconds(env.SLEEP_AFTER),
    });
  }

  /**
   * Whether the instance uses a Sprite. After the hub moves the container to or from Fly.io, an instance that already runs
   * stays where it is until it stops.
   */
  private async onSprite() {
    if (!(await this.sprite.running())) {
      // Without the origin, which older versions didn't save, a Sprite can't reach this Worker.
      return Boolean(this.env.SPRITE) && !this.ctx.container?.running && Boolean(await this.ctx.storage.get(ORIGIN));
    }
    if (this.env.SPRITE || (await this.sprite.manageable())) return true;
    // The hub no longer has a token, so the Sprite can't be used or deleted. It goes to sleep by itself.
    console.error(JSON.stringify({ sprite: "abandoned", reason: "The hub has no Sprites token." }));
    await this.sprite.forget();
    return false;
  }

  /**
   * Hands `run` to the runner in an alarm, so that the container may take
   * longer to start than the caller waits. It holds the run under `PENDING`
   * until `deliver` is done with it, and posts the run's first heartbeat,
   * which has the router start watching the run. `origin` is this Worker's URL.
   */
  async run(run: Run, origin: string) {
    // Saved for a container on Cloudflare too, since the hub can move it to Fly.io while the run waits.
    await this.ctx.storage.put(ORIGIN, origin);
    if (run.job) {
      // Schedule before acknowledging. If scheduling is repeated, the hub grants a single runner claim.
      if (await this.ctx.storage.get("scheduled")) return;
      if (run.job.resume) await this.ctx.storage.put("previousRun", run.job.resume.run);
      await this.schedule(0, "deliver", { run, since: Date.now() } satisfies PendingRun);
      await this.ctx.storage.put("scheduled", true);
      return;
    }
    // A retried inbox alarm dispatches the same run again.
    if (await this.ctx.storage.get(`${PENDING}${run.id}`)) return;
    await this.ctx.storage.put(`${PENDING}${run.id}`, run);
    await this.noteSelf(instanceName(run));
    await heartbeat(run);
    await this.schedule(0, "deliver", { run, since: Date.now() } satisfies PendingRun);
  }

  async previousRun(): Promise<string | undefined> {
    return this.ctx.storage.get("previousRun");
  }

  /** What `allowsState` needs to know of this instance for the state of a conversation. */
  async stateRecords(): Promise<StateRecords> {
    const [name, runs] = await Promise.all([this.ctx.storage.get(NAME), this.ctx.storage.get(CONVERSATIONS)]);
    return { name: name as string | undefined, runs: (runs ?? {}) as RunConversations };
  }

  /** Records the conversation and agent of a run or a resumed session, which lets the container use the session's saved state. */
  private async noteConversation(run: Parameters<typeof noteRun>[1]) {
    const runs = ((await this.ctx.storage.get(CONVERSATIONS)) ?? {}) as RunConversations;
    await this.ctx.storage.put(CONVERSATIONS, noteRun(runs, run));
  }

  /**
   * Waits for a free instance with the requested runtime. While Cloudflare
   * rolls out the image or has no capacity, try every `CAPACITY_RETRY_S`
   * for up to `CAPACITY_WAIT_MS`. Jobs keep their place while capacity is
   * unavailable. It stops waiting for an image whose
   * build failed. The run's first reply replaces the waiting message.
   * It posts the run's heartbeats until the runner takes the run, which
   * posts them from then on. The scheduled calls of `deliver` run one at a
   * time, so while it starts the container it also posts the heartbeats of
   * the other runs under `PENDING`, which wait for their turn. It drops a
   * run that the router marked lost. Its reply for a run that it couldn't
   * deliver is the run's last.
   */
  async deliver({ run, since, noticed }: PendingRun) {
    const key = `${PENDING}${run.id}`;
    if ((await heartbeat(run)) === "lost") {
      console.error(JSON.stringify({ run: run.id, lost: true }));
      await this.ctx.storage.delete(key);
      return;
    }
    // Recorded here and not in `run`, so that it includes a run that an older version of the Worker took.
    if (!run.job) await this.noteConversation(run);
    const beating = setInterval(() => void (run.job ? heartbeat(run) : this.beatPending()), HEARTBEAT_MS);
    let retrying = false;
    let started = false;
    try {
      await this.startRunner({ runtimes: run.runtimes, repo: run.repo, secrets: run.job?.secrets, job: Boolean(run.job) });
      started = true;
      await within(
        handoffRun(run, (url, init) => this.askRunner(url, init), AbortSignal.timeout(HANDOFF_TIMEOUT_MS)),
        HANDOFF_TIMEOUT_MS,
        `The runner didn't answer within ${HANDOFF_TIMEOUT_MS / 1000} seconds.`,
      );
      console.log(JSON.stringify({ run: run.id, repo: run.repo, container: run.container, delivered: true }));
    } catch (error) {
      const max = Number(this.env.MAX_INSTANCES);
      const rollout = error instanceof WaitingForImage;
      if (rollout || (!started && isCapacityError(error))) {
        const waited = Date.now() - since;
        console.error(JSON.stringify({ run: run.id, waiting: true, ms: waited, error: message(error) }));
        // An instance on the old image would stay on it while this run keeps it awake. So it stops once no other run
        // or connection uses it, and the next try starts it on the new image.
        const busy = rollout && (await this.busy());
        if (rollout && !busy) await ((await this.onSprite()) ? this.sprite.stop() : this.stop());
        const failure = rollout
          ? imageFailure(run.container, run.agent.runtime, busy ? 0 : waited, await this.failedBuild(run))
          : run.job || waited < CAPACITY_WAIT_MS
            ? undefined
            : capacityFailure(run.container, max);
        if (!failure) {
          const notice = rollout
            ? `> Waiting for Cloudflare to roll out the image with \`${run.agent.runtime}\` on \`${run.container}\`.`
            : capacityNotice(run.container, max);
          const posted = noticed ? undefined : await relay(run, notice);
          const next = posted ? { ...run, reply: { ...run.reply, message: posted } } : run;
          if (!run.job) await this.ctx.storage.put(key, next);
          await this.schedule(CAPACITY_RETRY_S, "deliver", { run: next, since: busy ? Date.now() : since, noticed: true } satisfies PendingRun);
          retrying = true;
          return;
        }
        await relay(run, failure, true);
      } else {
        console.error(JSON.stringify({ run: run.id, error: message(error) }));
        await relay(run, `The container \`${run.container}\` couldn't take the run: ${message(error)}`, true);
      }
    } finally {
      clearInterval(beating);
      if (!retrying) await this.ctx.storage.delete(key);
    }
  }

  /** The failed build of the run's container, if its last build failed. A deployer that doesn't answer is asked again at the next try. */
  private async failedBuild(run: Run) {
    try {
      return await this.env.DEPLOYER.failedBuild(run.repo, run.container);
    } catch (error) {
      console.error(JSON.stringify({ run: run.id, build: "unknown", error: message(error) }));
      return null;
    }
  }

  /** The environment variables that the runner starts with. */
  private async runnerEnv({ runtimes, repo, secrets, job }: RunnerCredentials) {
    return { ...(await this.env.DEPLOYER.credentials(runtimes, repo, secrets)), ...(job && { FACTORY_EXIT_AFTER_JOB: "1" }) };
  }

  /** Starts the container if it isn't running, and resolves once its runner answers. */
  private async startRunner(credentials: RunnerCredentials) {
    if (await this.onSprite()) {
      // The check comes first, so that a restart of this object can't leave a Sprite that nobody checks.
      if (!(await this.ctx.storage.get(CHECKING))) await this.scheduleCheck();
      const origin = (await this.ctx.storage.get(ORIGIN)) as string;
      if (await this.sprite.start(origin, credentials, SPRITE_START_TIMEOUT_MS)) return;
      // The hub moved the container back to Cloudflare, and the instance's Sprite is gone.
    }
    await this.startAndWaitForPorts({
      startOptions: { envVars: await this.runnerEnv(credentials) },
      cancellationOptions: { instanceGetTimeoutMS: START_TIMEOUT_MS, portReadyTimeoutMS: START_TIMEOUT_MS },
    });
  }

  private async askRunner(url: string, init?: RequestInit) {
    return (await this.onSprite()) ? this.sprite.fetch(url, init) : this.containerFetch(url, init);
  }

  private registry() {
    return this.env.OUTPOSTS.get(this.env.OUTPOSTS.idFromName(STATE_INSTANCE));
  }

  /** Runs every `CHECK_S` while the instance has a Sprite, and deletes the Sprite once it has no more work. */
  async checkSprite() {
    let running = true;
    try {
      running = (await this.onSprite()) && (await this.sprite.check());
      if (running) await this.registry().takePlace(this.ctx.id.toString());
    } catch (error) {
      console.error(JSON.stringify({ sprite: "check failed", error: message(error) }));
    }
    if (running) await this.scheduleCheck();
    else await this.ctx.storage.delete(CHECKING);
  }

  private async scheduleCheck() {
    await this.ctx.storage.put(CHECKING, true);
    await this.schedule(CHECK_S, "checkSprite");
  }

  /**
   * On the `STATE_INSTANCE` object: counts the instance `id` as running, and resolves to whether there was a place for
   * it. Cloudflare enforces `max_instances` only for its own containers.
   */
  async takePlace(id: string) {
    const places = (await this.ctx.storage.list({ prefix: PLACES })) as Map<string, number>;
    const taken = [...places].filter(([key, at]) => key !== `${PLACES}${id}` && Date.now() - at < PLACE_MS);
    if (!places.has(`${PLACES}${id}`) && taken.length >= Number(this.env.MAX_INSTANCES)) return false;
    await this.ctx.storage.put(`${PLACES}${id}`, Date.now());
    return true;
  }

  /** On the `STATE_INSTANCE` object: the instance `id` no longer runs. */
  async leavePlace(id: string) {
    await this.ctx.storage.delete(`${PLACES}${id}`);
  }

  /** Whether `token` is the one of the instance's Sprite. */
  async ownsMachine(token: string) {
    return this.sprite.allows(token);
  }

  /** What the instance's Sprite starts its runner with, or undefined if the runner has already started. */
  async startMachine() {
    const credentials = await this.sprite.startCredentials();
    return credentials && this.runnerEnv(credentials);
  }

  /** The runner of the instance's Sprite has ended. */
  async endMachine() {
    await this.sprite.stop();
  }

  /** The conversation of the run that the runner runs now, if there is one. */
  async conversation() {
    if (!(await this.running())) return undefined;
    const response = await this.askRunner("http://runner/status");
    const { running } = (await response.json()) as { running?: string[] };
    return runningConversation(((await this.ctx.storage.get(CONVERSATIONS)) ?? {}) as RunConversations, running);
  }

  /**
   * Has the `STATE_INSTANCE` object record this instance, since Durable
   * Objects can't be listed. A failure is only logged.
   */
  private async noteSelf(name: string) {
    const registry = this.env.OUTPOSTS.get(this.env.OUTPOSTS.idFromName(STATE_INSTANCE));
    await registry.noteInstance(name, this.ctx.id.toString()).catch((error: unknown) => {
      console.error(JSON.stringify({ instance: name, record: "failed", error: message(error) }));
    });
  }

  /** On the `STATE_INSTANCE` object: records the instance `name`, whose Durable Object ID is `id`. */
  async noteInstance(name: string, id: string) {
    await this.ctx.storage.put(`${INSTANCES}${name}`, { id, at: Date.now() });
  }

  /**
   * On the `STATE_INSTANCE` object: the instances that it has a record of.
   * It deletes the records of instances that no run or connection has used
   * for `INSTANCE_RECORD_MS`.
   */
  async instances() {
    const records = (await this.ctx.storage.list({ prefix: INSTANCES })) as Map<string, { id: string; at: number }>;
    const since = Date.now() - INSTANCE_RECORD_MS;
    const stale = [...records].filter(([, { at }]) => !(at >= since)).map(([key]) => key);
    // storage.delete takes at most 128 keys at once.
    for (let i = 0; i < stale.length; i += 128) await this.ctx.storage.delete(stale.slice(i, i + 128));
    return [...records]
      .filter(([, { at }]) => at >= since)
      .map(([key, { id, at }]) => ({ name: key.slice(INSTANCES.length), id, at }));
  }

  /** Whether this instance's container runs now. */
  async running() {
    return (await this.onSprite()) ? this.sprite.running() : (this.ctx.container?.running ?? false);
  }

  /**
   * Starts the container with the credentials that a run gets, if it isn't
   * running, and has the runner get it ready for a connection under the
   * request's lease. The runner holds the lease, and `onActivityExpired`
   * keeps the container awake while it does, since an SSH connection doesn't
   * count as activity. Throws `shellCapacityFailure` when Cloudflare has no
   * instance for the container.
   */
  async shell(request: OutpostShell): Promise<OutpostShellResult> {
    const onCloudflare = !this.env.SPRITE || this.ctx.container?.running;
    if (!onCloudflare || (await this.onSprite())) throw new Error(`The container \`${request.container}\` runs on Fly.io, and Factory can't connect to it yet.`);
    const place = instanceWorktree(request.name);
    if (!place) throw new Error(`${request.name} isn't an instance name.`);
    let env: Record<string, string> = {};
    if (request.renew) {
      // A sleeping container has no leases. A running one renews the lease without the credentials, which it already has.
      if (!this.ctx.container?.running) return { lapsed: true };
    } else {
      env = await this.env.DEPLOYER.credentials(request.runtimes, request.attach.repo);
      try {
        await this.startAndWaitForPorts({
          startOptions: { envVars: env },
          cancellationOptions: { instanceGetTimeoutMS: START_TIMEOUT_MS, portReadyTimeoutMS: START_TIMEOUT_MS },
        });
      } catch (error) {
        if (isCapacityError(error)) throw new Error(shellCapacityFailure(request.container, Number(this.env.MAX_INSTANCES)));
        throw error;
      }
      await this.noteSelf(request.name);
    }
    // The runner reads the saved state while it attaches. A renewal names no session, since the first request recorded it.
    await this.ctx.storage.put(NAME, request.name);
    const { session } = request.attach;
    if (session) await this.noteConversation({ id: `lease:${request.lease}`, conversation: { id: session.conversation }, agent: session.agent });
    const attach: Attach = { ...request.attach, ...place, lease: request.lease, ...(request.renew && { renew: true }), ms: LEASE_MS, env };
    const response = await this.containerFetch("http://runner/attach", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(attach),
    });
    const text = await response.text();
    if (response.status === 410) return { lapsed: true };
    if (!response.ok) {
      let error = `The runner refused the connection with status ${response.status}: ${text.slice(0, 500)}`;
      try {
        error = (JSON.parse(text) as { error: string }).error ?? error;
      } catch {}
      if (response.status === 409 || response.status === 422) return { refused: response.status, error };
      throw new Error(error);
    }
    console.log(JSON.stringify({ instance: request.name, lease: request.lease, attached: true }));
    return { id: this.ctx.id.toString(), answer: JSON.parse(text) as AttachResult };
  }

  /** Has the runner end the lease, if the container runs. */
  async release(lease: string) {
    if (!this.ctx.container?.running) return;
    const response = await this.containerFetch("http://runner/release", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ lease }),
    });
    await response.text();
  }

  /** Posts a heartbeat for each run under `PENDING`. */
  private async beatPending() {
    const pending = (await this.ctx.storage.list({ prefix: PENDING })) as Map<string, Run>;
    await Promise.all([...pending.values()].map((run) => heartbeat(run)));
  }

  /** Whether the runner has a run or a connection. A runner that doesn't answer counts as idle. */
  private async busy() {
    if (!(await this.running())) return false;
    try {
      const response = await this.askRunner("http://runner/status");
      const { active, leases = 0 } = (await response.json()) as { active: number; leases?: number };
      return active > 0 || leases > 0;
    } catch (error) {
      console.error(JSON.stringify({ status: message(error) }));
      return false;
    }
  }

  // A run can last longer than `sleepAfter` without a request to the object,
  // and an SSH connection makes no request to it.
  override async onActivityExpired() {
    if (!(await this.busy())) await super.onActivityExpired();
  }
}

// The setter registers the handlers by class name. A static field would
// define its own property instead, and the proxy wouldn't find them. The
// proxy tries exact hosts before globs, so the glob leaves state and runner.
OutpostContainer.outboundByHost = {
  [STATE_HOST]: stateStore,
  [RUNNER_HOST]: runnerSource,
  [`*${SERVICE_SUFFIX}`]: service,
};

/**
 * Takes the requests of a Sprite's supervisor, which has no interception of its outbound requests. `/machine/start` and
 * `/machine/ended` are about its runner, and `/machine/hosts/<host>/<path>` is a request that a program in the Sprite made
 * to `http://<host>/<path>`. `MACHINE_HEADER` is `<Durable Object ID>.<token>`.
 */
const machineRequest = async (request: Request, env: Env) => {
  const [containerId = "", token = ""] = (request.headers.get(MACHINE_HEADER) ?? "").split(".");
  if (!/^[0-9a-f]{64}$/.test(containerId)) return new Response("forbidden", { status: 403 });
  let id: DurableObjectId;
  try {
    id = env.OUTPOSTS.idFromString(containerId);
  } catch {
    // The ID is of another namespace.
    return new Response("forbidden", { status: 403 });
  }
  const instance = env.OUTPOSTS.get(id);
  if (!(await instance.ownsMachine(token))) return new Response("forbidden", { status: 403 });
  const url = new URL(request.url);
  if (url.pathname === "/machine/start" && request.method === "POST") {
    const variables = await instance.startMachine();
    if (!variables) return new Response("the runner has already started", { status: 409 });
    const { services } = await env.DEPLOYER.sprites();
    return json(200, { env: variables, hosts: [STATE_HOST, RUNNER_HOST, ...services.map((name) => `${name}${SERVICE_SUFFIX}`)] });
  }
  if (url.pathname === "/machine/ended" && request.method === "POST") {
    await instance.endMachine();
    return json(200, {});
  }
  const [, host, path] = /^\/machine\/hosts\/([^/]+)(\/.*)$/.exec(url.pathname) ?? [];
  if (!host || !path) return new Response("not found", { status: 404 });
  const headers = new Headers(request.headers);
  const length = headers.get(MACHINE_LENGTH_HEADER);
  headers.delete(MACHINE_HEADER);
  headers.delete(MACHINE_LENGTH_HEADER);
  if (length) headers.set("content-length", length);
  const original = new Request(`http://${host}${path}${url.search}`, {
    method: request.method,
    headers,
    body: request.body,
    redirect: "manual",
    ...(request.body && { duplex: "half" }),
  } as RequestInit);
  if (host === STATE_HOST) return stateStore(original, env, { containerId });
  if (host === RUNNER_HOST) return runnerSource(original, env);
  if (host.endsWith(SERVICE_SUFFIX)) return service(original, env, { containerId });
  return new Response("not found", { status: 404 });
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** The answers to the deployer's requests other than runs, by path. */
const outpostRoutes: Record<string, (body: string, env: Env) => Promise<unknown>> = {
  "/instances": async (_body, env) => {
    const stub = (name: string) => env.OUTPOSTS.get(env.OUTPOSTS.idFromName(name));
    const records = await stub(STATE_INSTANCE).instances();
    const instances = await Promise.all(records.map(async ({ name }) => ({ name, running: await stub(name).running() })));
    return { instances } satisfies OutpostInstances;
  },
  "/shell": async (body, env) => {
    const request = JSON.parse(body) as OutpostShell;
    return env.OUTPOSTS.get(env.OUTPOSTS.idFromName(request.name)).shell(request);
  },
  "/release": async (body, env) => {
    const { name, lease } = JSON.parse(body) as OutpostRelease;
    await env.OUTPOSTS.get(env.OUTPOSTS.idFromName(name)).release(lease);
    return { ok: true };
  },
};

/**
 * Takes requests from the hub's deployer, each signed with a key derived
 * from the root key: `POST /runs` hands a run to its instance's container,
 * and `POST /jobs` does the same for a step of a job,
 * `POST /instances` lists the instances that have taken a run, and `POST
 * /shell` and `POST /release` start and end a connection's lease.
 */
export default {
  async fetch(request: Request, env: Env) {
    const { pathname, origin } = new URL(request.url);
    if (pathname.startsWith("/machine/")) return machineRequest(request, env);
    const route = request.method === "POST" ? outpostRoutes[pathname] : undefined;
    if (route) {
      const timestamp = request.headers.get(OUTPOST_HEADERS.timestamp) ?? "";
      const signature = request.headers.get(OUTPOST_HEADERS.signature) ?? "";
      const body = await request.text();
      const age = Date.now() - Number(timestamp);
      if (!(age >= -RUN_MAX_AGE_MS && age <= RUN_MAX_AGE_MS)) return new Response("stale", { status: 401 });
      if (!(await env.DEPLOYER.verifyRequest(env.WORKER_NAME, pathname, timestamp, body, signature))) {
        return new Response("bad signature", { status: 401 });
      }
      try {
        return json(200, await route(body, env));
      } catch (error) {
        return json(502, { error: message(error) });
      }
    }
    if (request.method !== "POST" || !["/runs", "/jobs"].includes(pathname)) return new Response("not found", { status: 404 });
    const timestamp = request.headers.get(OUTPOST_HEADERS.timestamp) ?? "";
    const signature = request.headers.get(OUTPOST_HEADERS.signature) ?? "";
    const body = await request.text();
    const age = Date.now() - Number(timestamp);
    if (!(age >= -RUN_MAX_AGE_MS && age <= RUN_MAX_AGE_MS)) return new Response("stale", { status: 401 });
    if (!(await env.DEPLOYER.verifyRun(env.WORKER_NAME, timestamp, body, signature))) {
      return new Response("bad signature", { status: 401 });
    }
    const run = JSON.parse(body) as Run;
    if (mustWait(run, env.RUNTIMES)) return new Response("building", { status: 503 });
    await env.OUTPOSTS.get(env.OUTPOSTS.idFromName(run.job ? jobInstance(run.id) : instanceName(run))).run(run, origin);
    return new Response(null, { status: 202 });
  },
};

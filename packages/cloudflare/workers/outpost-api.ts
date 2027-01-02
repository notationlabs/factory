import { SpriteCapacityError, type SpriteAccess, type SpriteImage } from "./sprite-machine.ts";
import type { CredentialRequest, CredentialResult } from "./credentials.ts";
import type { ShellRefusal } from "@notation/factory";
import type { Attach, AttachResult, Run } from "@notation/factory/router";
import type { RunConversations } from "./services.ts";

/** An image build that ended without an image. `url` is its page, which has the log. */
export type FailedBuild = { outcome: "failure" | "cancelled"; url?: string };

/** What an outpost Worker calls on the hub's deployer, over its service binding. */
export type DeployerService = {
  /** Whether `signature` is the deployer's signature of a run for the outpost Worker `worker`. */
  verifyRun(worker: string, timestamp: string, body: string, signature: string): Promise<boolean>;
  /** Whether `signature` is the deployer's signature of a request to `path` of the outpost Worker `worker`, other than a run. */
  verifyRequest(worker: string, path: string, timestamp: string, body: string, signature: string): Promise<boolean>;
  /** With `requested`, includes only the named outpost secrets. Without it, excludes secrets reserved for jobs. */
  credentials(runtimes: string[], repo: string, requested?: string[]): Promise<Record<string, string>>;
  /** What an outpost Worker needs to use its containers' Fly.io Sprites. */
  sprites(): Promise<SpriteAccess>;
  /** The image for a new Sprite of the outpost Worker `worker`. */
  spriteImage(worker: string): Promise<SpriteImage>;
  /** The source of the hub's runner module at `path`, such as `runtimes/claude.ts`, or null if it has none. */
  runnerModule(path: string): Promise<string | null>;
  credential(request: CredentialRequest): Promise<CredentialResult>;
  /** How the last image build of the repo's container went wrong, or null if it succeeded or hasn't finished. */
  failedBuild(repo: string, container: string): Promise<FailedBuild | null>;
  getState(container: string, key: string): Promise<ReadableStream | null>;
  /** Stores `length` bytes of `body`. */
  putState(container: string, key: string, body: ReadableStream | null, length: number): Promise<void>;
};

/** The headers that the deployer signs its requests to an outpost Worker with, runs and the others alike. */
export const OUTPOST_HEADERS = { timestamp: "x-factory-timestamp", signature: "x-factory-signature" } as const;

/** How long a connection's lease keeps an instance awake, unless the CLI asks again. */
export const LEASE_MS = 5 * 60 * 1000;

/** The outpost Worker's answer to `POST /instances`: each instance that has taken a run, and whether its container runs now. */
export type OutpostInstances = { instances: { name: string; running: boolean }[] };

/**
 * What the deployer posts to an outpost Worker's `POST /shell`. The
 * instance's Durable Object adds the worktree, the lease's length and the
 * credentials to `attach`, and posts it to the runner. `renew` asks to renew
 * `lease`, which the runner must still have.
 */
export type OutpostShell = {
  name: string;
  container: string;
  lease: string;
  renew?: boolean;
  runtimes: string[];
  attach: Omit<Attach, "lease" | "renew" | "ms" | "env" | "worktree" | "conversation">;
};

/**
 * The outpost Worker's answer to `POST /shell`: the instance's Durable
 * Object ID, and the runner's answer. `lapsed` answers a renewal of a lease
 * that the runner no longer has, and a `ShellRefusal` passes on the runner's
 * 409 or 422.
 */
export type OutpostShellResult = { id: string; answer: AttachResult } | { lapsed: true } | ShellRefusal;

/** What the deployer posts to an outpost Worker's `POST /release`. */
export type OutpostRelease = { name: string; lease: string };

/** The router Worker's entrypoint that outpost Workers bind to reach the hub's services. */
export const SERVICE_GATEWAY = "ServiceGateway";

/** The class of an outpost Worker's container, which its `wrangler.json` names. */
export const CONTAINER_CLASS = "OutpostContainer";

/**
 * The name of the Durable Object that takes `run`, which has its own
 * container: one for each branch worktree, and one for each conversation's
 * scratch worktree. Runs in the same worktree queue in its container. It is
 * `instanceName` of `@notation/factory/router`, copied so that the outpost
 * Worker's bundle takes only types from the router.
 */
export const instanceName = (run: Pick<Run, "worktree" | "conversation">) =>
  run.worktree ? `worktree:${run.worktree.branch}` : `scratch:${run.conversation.id}`;

/** The worktree of an instance name, as an `Attach` names it. Undefined if it isn't an instance name. */
export const instanceWorktree = (name: string): Pick<Attach, "worktree" | "conversation"> | undefined => {
  if (name.startsWith("worktree:") && name.length > "worktree:".length) return { worktree: { branch: name.slice("worktree:".length) } };
  if (name.startsWith("scratch:") && name.length > "scratch:".length) return { conversation: name.slice("scratch:".length) };
  return undefined;
};

/**
 * The name of the Durable Object whose id keys the state store of every
 * container of an outpost Worker. It was the only Durable Object before
 * each worktree had its own, so the state it saved stays where it was.
 */
export const STATE_INSTANCE = "outpost";

export const jobInstance = (id: string) => `job:${id}`;

/** The runner's `slug`, which it names conversations and agents with in the state store's keys. */
const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9._-]+/g, "-");

/**
 * What an instance's Durable Object recorded from the hub's signed requests.
 * `previous` is the run that a job's step continues, `name` the instance name
 * that a connection asked for, and `runs` the runs and resumed sessions that
 * the instance took.
 */
export type StateRecords = { previous?: string; name?: string; runs?: RunConversations };

/**
 * Whether the container `containerId` may use `key` of the state store, which
 * all containers of the Worker share. An instance may use:
 *
 * - `worktrees/<branch>` and `scratch/<conversation>`, if it is the instance of that worktree
 * - `sessions/<conversation>/<agent>`, if it took a run of that agent in that conversation, or someone resumed that session in it
 * - `jobs/<run>`, to write its own files, and to read the checkpoint of the run that it continues
 */
export const allowsState = (
  key: string,
  method: string,
  containerId: string,
  namespace: { idFromName(name: string): { toString(): string } },
  { previous, name = "", runs = {} }: StateRecords = {},
) => {
  const isInstance = (instance: string) => namespace.idFromName(instance).toString() === containerId;
  const [kind, id = ""] = key.split("/");
  if (kind === "jobs") {
    // Even the other steps of the same job can have different secrets.
    if (method === "GET") return Boolean(previous) && (key === `jobs/${previous}/checkout.bundle` || key === `jobs/${previous}/session.tar.gz`);
    return method === "PUT" && isInstance(jobInstance(id));
  }
  if (kind === "worktrees") {
    const branch = /^worktrees\/([^/]+?)(\.bundle|\.tmp\.tar\.gz)$/.exec(key)?.[1];
    // `/` is the only character of a branch name that the runner has to encode.
    return branch !== undefined && isInstance(`worktree:${branch.replaceAll("%2F", "/")}`);
  }
  const taken = Object.values(runs);
  if (kind === "scratch") {
    // A slug doesn't say which conversation it came from, so this checks the conversations that the instance knows.
    return [instanceWorktree(name)?.conversation, ...taken.map((run) => run.conversation)].some(
      (conversation) =>
        conversation !== undefined &&
        isInstance(`scratch:${conversation}`) &&
        [".bundle", ".tmp.tar.gz"].some((extension) => key === `scratch/${slug(conversation)}${extension}`),
    );
  }
  return taken.some(({ conversation, agent }) => {
    const sessions = `sessions/${slug(conversation)}/`;
    // A record from before version 0.24 doesn't name its agent, and its run may still be in progress.
    if (agent === undefined) return key.startsWith(sessions);
    return [".json", ".tar.gz"].some((extension) => key === `${sessions}${slug(agent)}${extension}`);
  });
};

/** How long a run waits for a free container instance before it fails. */
export const CAPACITY_WAIT_MS = 30 * 60 * 1000;

/** How long a run waits between tries to get a container instance. */
export const CAPACITY_RETRY_S = 60;

/**
 * Whether `error`, from starting a container, means Cloudflare has no
 * instance for it now: the Worker has `max_instances` containers running,
 * the account is at its limits, the image is still provisioning, or
 * containers start too fast.
 */
export const isCapacityError = (error: unknown) => {
  if (error instanceof SpriteCapacityError) return true;
  const text = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return (
    text.includes("there is no container instance that can be provided") ||
    text.includes("maximum number of running container instances exceeded") ||
    text.includes("you are requesting too many containers per second")
  );
};

/** What a run that waits for a free container instance posts once. */
export const capacityNotice = (container: string, maxInstances: number) =>
  `> No instance of the container \`${container}\` is free. It runs at most ${maxInstances} at once, one for each worktree, or Cloudflare may still be provisioning it. This run waits up to ${CAPACITY_WAIT_MS / 60_000} minutes for one.`;

/** What a run that found no free container instance in time posts. */
export const capacityFailure = (container: string, maxInstances: number) =>
  `The container \`${container}\` had no free instance for ${CAPACITY_WAIT_MS / 60_000} minutes, so this run didn't start. It runs at most ${maxInstances} at once (\`maxInstances\` on the deployer). Mention the agent again to try again.`;

/** Why a shell or resume couldn't wake an instance. */
export const shellCapacityFailure = (container: string, maxInstances: number) =>
  `The container \`${container}\` is already running its maximum of ${maxInstances} instances, one for each worktree, or Cloudflare may still be provisioning it. Try again when an instance sleeps, or raise \`maxInstances\` on the deployer.`;

/** Resolves as `promise` does, or rejects with `reason` once `ms` have passed. */
export const within = async <T>(promise: Promise<T>, ms: number, reason: string) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(reason)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
};

export class WaitingForImage extends Error {
  constructor() {
    super("The running image doesn't include the requested runtime.");
  }
}

/**
 * What a run that waits for an image with its runtime posts when it gives
 * up, or undefined while the image may still arrive. A build uploads the
 * Worker before the image is in place, so a build that fails in between
 * leaves a Worker whose image never comes.
 */
export const imageFailure = (container: string, runtime: string, waited: number, build: FailedBuild | null) => {
  if (build) {
    const outcome = build.outcome === "failure" ? "failed" : "was cancelled";
    return `The image build of container \`${container}\` ${outcome}, and the image that it runs now doesn't include \`${runtime}\`.${build.url ? ` The build's log: ${build.url}` : ""}`;
  }
  if (waited < CAPACITY_WAIT_MS) return undefined;
  return `The image with \`${runtime}\` didn't reach \`${container}\` within ${CAPACITY_WAIT_MS / 60_000} minutes. Check the container rollout.`;
};

/** Whether the image can run the agent. A job's command in a container without runtimes names none, and any image can run it. */
const hasRuntime = (runtimes: string[] | undefined, { agent }: Pick<Run, "agent">) => !agent.runtime || Boolean(runtimes?.includes(agent.runtime));

/** The Worker can reach the old image during a rollout. Only retry before POST, which may queue the run even if its response is lost. */
export const handoffRun = async (
  run: Pick<Run, "agent">,
  request: (url: string, init: RequestInit) => Promise<Response>,
  signal: AbortSignal,
) => {
  const status = await request("http://runner/status", { signal });
  const body = await status.text();
  if (!status.ok) throw new Error(`The runner refused the status check with status ${status.status}: ${body}`);
  const { runtimes } = JSON.parse(body) as { runtimes?: string[] };
  if (!hasRuntime(runtimes, run)) throw new WaitingForImage();

  const response = await request("http://runner/runs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(run),
    signal,
  });
  // The container stays awake until the Worker reads the response body.
  const result = await response.text();
  if (!response.ok) throw new Error(`The runner refused the run with status ${response.status}: ${result}`);
};

/**
 * Whether a queue from before version 0.15 made the job's run. While the hub is upgraded, its job queue can keep running
 * the old code for some minutes.
 */
export const isOldJobRun = (run: Run) => Boolean(run.job && "node" in run.job);

/** Whether the Worker can't take the run yet. An old job queue tries again until it's replaced. */
export const mustWait = (run: Run, runtimes: string[]) => !hasRuntime(runtimes, run) || isOldJobRun(run);

import type { JobSnapshot, Program, savedJobProgram } from "../deployer/index.ts";
import type { JobProgress, JobReplay } from "../lib/job-protocol.ts";
import { jobConfig, type JobIssue, type JobQueue } from "./jobs.ts";
import type { Instance, ReleaseRequest, ShellAccess, ShellRefusal, ShellRequest } from "../contracts/hub.ts";
import type { EventEntry, OutpostConfig, TriggerEntry } from "../contracts/outpost.ts";
import type { AccessPermission, RepoPattern, RouterConfig, ServiceEntry } from "../contracts/router.ts";
import { allowsRepo } from "../lib/repos.ts";
import { allowedRepos, granted } from "./access.ts";
import {
  type ContainerBuild,
  type DeliveriesResult,
  type DeployLog,
  type JobsRequest,
  type JobsResult,
  type ReplayRequest,
  type ReplayResult,
  type ReposResult,
  SESSION_TTL_MS,
  type SessionRequest,
  type SessionResult,
  type SignInRequest,
  type SignInResult,
  signSession,
  verifySession,
} from "./admin.ts";
import type {
  AuthorCheck,
  BuildCheck,
  Delivery,
  FactoryStatus,
  Operator,
  RemoteChannel,
  SourceChange,
  SourceFiles,
} from "./channel.ts";
import {
  BUILD_POLL_MS,
  BUILD_WAIT_MS,
  type DeliveryRecord,
  failureNotice,
  type Inbox,
  isLost,
  KEEP_DELIVERY_MS,
  LOST_ERROR,
  lostAt,
  lostNotice,
  MAX_RESUMES,
  nextTry,
  restartingNotice,
  RESUME_DELAY_MS,
  resumingNotice,
  STOPPED_ERROR,
  type TriggerDispatch,
  waitingNotice,
  type Watch,
} from "./deliveries.ts";
import {
  type BuildReportRequest,
  type Heartbeat,
  type HeartbeatResult,
  isBranchName,
  type MessagesRequest,
  type MessagesResult,
  type Relay,
  type RelayResult,
  type ReplyTicket,
  replyTtl,
  type RestartTicket,
  type Run,
  type RunReport,
  type RunResult,
  signMessage,
  signRestart,
  signTicket,
  signTokenTicket,
  type TokenRequest,
  type ProviderTokens,
  type TokenResult,
  type Tokens,
  verifyBuildReport,
  verifyMessage,
  verifyRestart,
  verifyTicket,
  verifyTokenTicket,
} from "./run.ts";
import { endedEvents, type RemoteService, sendEvents } from "./service-events.ts";
import type { RemoteTokenProvider } from "./token-provider.ts";
import { checkOutpost, type OutpostCheck } from "./check.ts";
import { containerRoutes, sessionPage } from "./containers.ts";
import { replyFooter } from "./footer.ts";
import {
  assignSession,
  instanceName,
  noteRuntimeSession,
  SESSION_PATH,
  type SessionRecord,
  type SessionStore,
  sessionUrl,
} from "./sessions.ts";
import { SYNC_HEADER, verifySync } from "./sync.ts";

/** The KV key that the deployer stores a repo's outpost config under. `repo` is `owner/name`. */
export const outpostKey = (repo: string) => `outposts/${repo.toLowerCase()}`;

/** Where the router reads its state, and finds each connection's channel. Each platform adapts its own storage to it. */
export type RouterStore = {
  config: Partial<RouterConfig>;
  /** The channel that the router reaches by `binding`, the name in a connection's entry. */
  channel(binding: string): RemoteChannel | undefined;
  /** The token provider that the router reaches by `binding`, the name in its entry. */
  tokenProvider?(binding: string): RemoteTokenProvider | undefined;
  /** A service that gets events. */
  service?(entry: ServiceEntry): RemoteService | undefined;
  outpost(repo: string): Promise<OutpostConfig | undefined>;
  deployer?: RemoteDeployer;
  /** The root key, which the router derives its own keys from. */
  rootKey(): Promise<string>;
  /** The key that deploy signs `POST /sync` with. Without it, the router refuses every sync. */
  syncKey?(): Promise<string | undefined>;
  /** Keeps `task` running after the response, where the platform allows it. Without it, the router waits for the task. */
  background?(task: Promise<unknown>): void;
  /** Where the router saves deliveries, which dispatches them and keeps the failed ones. */
  inbox: Inbox;
  jobs?: JobQueue;
  /** Where the router keeps each repo's last deploy. Without it, operators can't list deploys. */
  deploys?: DeployLog;
  /** Where the router keeps each session's record, by its session ID. Without it, runs get no session ID, and replies no footer. */
  sessions?: SessionStore;
  /**
   * Deploys each change with `redeployRepo`, without the time limit of a
   * request, and retries those that throw. A new change of a repo replaces
   * the repo's earlier one. Without it, the router deploys the repos in the
   * background, and doesn't retry them.
   */
  queueDeploys?(changes: SourceChange[]): Promise<void>;
};

/** The deployer, as the router calls it. */
export type RemoteDeployer = {
  /** Evaluates the repo's `.factory/` files and stores its outpost config. Resolves to the status to show on the repo. */
  deploy(repo: string, source: SourceFiles): Promise<FactoryStatus>;
  /** Evaluates the repo's `.factory/` files, by their path in it, and resolves to the outpost config. Throws the config's error. Without it, the router deploys a config that it hasn't checked. */
  evaluate?(repo: string, files: Record<string, string>): Promise<OutpostConfig>;
  /** Removes the repo's outpost config. */
  remove(repo: string): Promise<void>;
  /** Calls the worktree function of the repo's trigger with `payload`, in the isolate that evaluates configs. */
  worktree(repo: string, trigger: string, payload: unknown): Promise<string | undefined>;
  /** The program of the repo's workflows, and the outpost config that it belongs to. */
  jobSnapshot?(repo: string, job?: string): Promise<JobSnapshot>;
  /** The program that continues a job from version 0.14. */
  savedJobProgram?(...workflow: Parameters<typeof savedJobProgram>): Promise<Program>;
  /** Runs a job's workflow in the isolate until it waits for a step that hasn't ended. */
  replay?(program: Program, input: JobReplay): Promise<JobProgress>;
  /** Hands `run` to its container, which queues it. Throws if the container refuses it or doesn't answer. */
  run(run: Run): Promise<RunResult>;
  /** The container's instances that have taken a run. */
  instances?(repo: string, container: string): Promise<Instance[]>;
  /**
   * Wakes the instance, restores its worktree, keeps it awake for
   * `leaseMs`, and says how to connect. With `session`, it also restores
   * the session's transcript, and holds the worktree until the lease ends.
   * Resolves to "lapsed" for a renewal of a lease that the instance no
   * longer has, and to a `ShellRefusal` when the instance refuses the
   * connection. Throws with a message for the person if it can't.
   */
  shell?(request: ShellRequest): Promise<ShellAccess | ShellRefusal | "lapsed">;
  /** Ends a lease that `shell` gave. A resumed session's worktree and transcript are saved first. */
  release?(request: ReleaseRequest): Promise<void>;
};

/** The name of the check that shows the build of a container's image, such as `factory/build dev`. */
export const buildCheckName = (container: string) => `factory/build ${container}`;

/** The directory of a repo that holds its outpost's files. */
export const FACTORY_DIR = ".factory";

/** A trigger that a delivery matched. `run` is the id of the run it started, if its author may start one. */
export type TriggerMatch = { trigger: string; author: AuthorCheck; run?: string };

/** The router's page that a lost run's restart link opens. */
export const RESTART_PATH = "/restart";

/** The router's page that the sign-in of a restart link sends the browser back to. A code host's App must allow it as a redirect URL. */
export const RESTART_CALLBACK_PATH = "/restart/callback";

/** The router's page that says a run is starting again. The callback redirects to it, so reloading the page doesn't send GitHub's code again. */
const RESTARTED_PATH = "/restart/started";

/** The path that a connection's platform delivers to. `key` is the connection's key, such as `github/gh`. */
export const webhookPath = (key: string) => `/webhook/${key}`;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** The connections whose channel the router can reach, by key. */
const channels = (store: RouterStore) =>
  Object.entries(store.config.connections ?? {}).flatMap(([key, entry]) => {
    const channel = entry.channel && store.channel(entry.channel);
    return channel ? [{ key, entry, channel }] : [];
  });

/**
 * Handles a delivery to a connection's webhook path:
 * 1. Finds the connection's channel.
 * 2. Has the channel verify and parse the delivery.
 * 3. Reads the outpost of the delivery's repo, and matches the triggers on
 *    channels of the delivery's connection and scope.
 * 4. If any match's author may start a run, saves the delivery to the
 *    inbox before it answers, and the inbox dispatches it with `advance`.
 *    A delivery whose connection and id the inbox has seen is a duplicate,
 *    and starts nothing.
 */
const webhook = async (request: Request, key: string, store: RouterStore) => {
  const found = channels(store).find((c) => c.key === key);
  if (!found) return json(404, { error: `no channel for connection ${key}` });
  const { entry, channel } = found;
  const name = key.slice(entry.provider.length + 1);

  const received = await channel.receive(request);
  if (received.status === "rejected") return json(401, { error: received.reason });
  if (received.status === "ignored") return json(200, { ignored: received.reason });
  if (received.status === "source") {
    return source(key, received.changes, channel, store);
  }

  const { delivery } = received;
  const summary = { delivery: delivery.id, connection: key, event: delivery.event, scope: delivery.scope };
  const outpost = await store.outpost(delivery.repo);
  if (!outpost) return json(202, { ...summary, ignored: "no outpost" });

  const id = delivery.id || crypto.randomUUID();
  const origin = new URL(request.url).origin;
  const events = delivery.ended ? endedEvents(store.config, id, delivery.repo, delivery.ended) : [];
  if (events.length) {
    await store.inbox.receive({ id: `${id}:events`, connection: key, delivery, origin, received: Date.now(), dispatches: [], events });
  }

  const matches: TriggerMatch[] = [];
  const dispatches: TriggerDispatch[] = [];
  const selectors = selectorsOf(outpost, entry.provider, delivery);
  for (const [id, trigger] of Object.entries(outpost.triggers ?? {})) {
    if (!listens(outpost, trigger, entry.provider, name, delivery)) continue;
    const author = await channel.match(trigger.match, delivery, selectors);
    if (!author) continue;
    if (author.result !== "allowed") {
      matches.push({ trigger: id, author });
      continue;
    }
    const run = crypto.randomUUID();
    matches.push({ trigger: id, author, run });
    dispatches.push({ trigger: id, run, state: "pending" });
  }
  // Before a job is queued, so that an issue opened with the pause label starts paused.
  const switched = await switchJobs(outpost, entry.provider, name, channel, delivery, store);
  const jobs: string[] = [];
  if (outpost.jobs && entry.provider === "github" && delivery.event === "issues") {
    const { issue, action, label, sender } = delivery.payload as {
      issue?: JobIssue & { pull_request?: unknown }; action: string; label?: { name: string }; sender?: { login: string };
    };
    if (issue && !issue.pull_request && Number.isSafeInteger(issue.number) && sender?.login) {
      for (const [nameOfJob, job] of Object.entries(outpost.jobs)) {
        if (!listens(outpost, job, entry.provider, name, delivery)) continue;
        if (action === "labeled" && !job.match.labels.some((l) => l.toLowerCase() === label?.name?.toLowerCase())) continue;
        if ((await channel.match(job.match, delivery, selectors))?.result !== "allowed") continue;
        if (!store.jobs || !store.deployer?.jobSnapshot) return json(503, { error: "The hub has no job queue." });
        if (!delivery.id) return json(400, { error: "The job needs a GitHub delivery ID." });
        // The agents and the container must come from the same files as the workflow.
        let snapshot: JobSnapshot;
        try {
          snapshot = await store.deployer.jobSnapshot(delivery.repo, nameOfJob);
        } catch (error) {
          console.error(JSON.stringify({ ...summary, job: nameOfJob, error: message(error) }));
          return json(502, { error: `The hub couldn't read the workflow of job ${nameOfJob}. ${message(error)}` });
        }
        const saved = snapshot.outpost.jobs?.[nameOfJob];
        if (!saved) return json(503, { error: `The outpost that declares job ${nameOfJob} is still being deployed.` });
        const accepted = await store.jobs.enqueue({
          delivery: id, action, connection: key, origin, repo: delivery.repo, name: nameOfJob,
          ...jobConfig(saved, snapshot.outpost),
          issue: { number: issue.number, title: issue.title, body: issue.body },
          program: snapshot.program, ...(saved.nodes && { workflow: saved }),
        });
        if (accepted) jobs.push(nameOfJob);
      }
    }
  }
  if (dispatches.length) {
    const record: DeliveryRecord = {
      id,
      connection: key,
      delivery,
      origin,
      received: Date.now(),
      dispatches,
    };
    if (!(await store.inbox.receive(record))) {
      const result = { ...summary, duplicate: true };
      console.log(JSON.stringify(result));
      return json(200, result);
    }
  }
  const result = { ...summary, matches, ...(jobs.length && { jobs }), ...switched };
  console.log(JSON.stringify(result));
  return json(202, result);
};

/**
 * Pauses and resumes the jobs whose `pause` and `resume` match the delivery, and resolves to their names. An event on an
 * issue is for the job of that issue. Any other event is for all jobs of that name in the repo.
 */
const switchJobs = async (
  outpost: OutpostConfig, provider: string, name: string, channel: RemoteChannel, delivery: Delivery<unknown>, store: RouterStore,
) => {
  const names: { resumed?: string[]; paused?: string[]; stopped?: string[] } = {};
  const { issue } = (delivery.payload ?? {}) as { issue?: { number: number; pull_request?: unknown } };
  // An event on a pull request isn't for an issue, and must not pause the job for all issues.
  if (provider === "github" && (!issue || issue.pull_request)) return names;
  /** Whether the event asks for `command`, and when that happened, if the platform says so. */
  const commanded = async (command: "pause" | "resume", selector: EventEntry | undefined) => {
    if (!selector || !listens(outpost, selector, provider, name, delivery)) return undefined;
    const match = await channel.match(selector.match, delivery, [], command);
    return match?.result === "allowed" ? { at: match.at ?? delivery.at } : undefined;
  };
  const { sender } = (delivery.payload ?? {}) as { sender?: { login: string } };
  for (const [id, job] of Object.entries(outpost.jobs ?? {})) {
    // The person needs the same access as for a pause.
    if (job.stop && issue && await commanded("pause", job.stop)) {
      const stopped = await store.jobs?.stop?.(delivery.repo, { issue: issue.number, job: id, by: sender?.login ?? "A person" });
      if (stopped?.length) (names.stopped ??= []).push(...stopped);
    }
    const pause = await commanded("pause", job.pause);
    const resume = await commanded("resume", job.resume);
    if (!pause && !resume) continue;
    // If an event asks for both, only the later one counts, or the pause. A resume before the pause could let a step start.
    const paused = pause !== undefined && !(resume && (pause.at ?? 0) < (resume.at ?? 0));
    const { at } = (paused ? pause : resume)!;
    if (!store.jobs) throw new Error("The hub has no job queue.");
    const jobs = await store.jobs.pause(delivery.repo, {
      paused, job: id, delivery: delivery.id, ...(at !== undefined && { at }), ...(provider === "github" && { issue: issue!.number }),
    });
    if (jobs) (names[paused ? "paused" : "resumed"] ??= []).push(id);
  }
  return names;
};

/** Whether `trigger` listens on a channel of the delivery's connection and scope, for the delivery's event. `name` is the connection's name. */
const listens = (outpost: OutpostConfig, trigger: Pick<TriggerEntry, "channel" | "event">, provider: string, name: string, delivery: Delivery<unknown>) => {
  const target = outpost.channels?.[trigger.channel];
  return (
    trigger.event === delivery.event &&
    target?.provider === provider &&
    target.connection === name &&
    target.scope === delivery.scope
  );
};

/** The selectors of the outpost's triggers on any of the provider's connections with the delivery's scope, for any event. */
const selectorsOf = (outpost: OutpostConfig, provider: string, delivery: Delivery<unknown>) =>
  Object.values(outpost.triggers ?? {})
    .filter((t) => {
      const target = outpost.channels?.[t.channel];
      return target?.provider === provider && target.scope === delivery.scope;
    })
    .map((t) => t.match);

/**
 * Tries a saved delivery's dispatches that are due, or sends its events
 * that are due, and resolves to when to call it again, if any is left to
 * try. It changes `record`, which the caller saves. For dispatches, it does
 * the following:
 * 1. Reads the repo's outpost config as it is now.
 * 2. Has the channel show on the delivery's post that a run is starting,
 *    once. It passes the channel the selectors of the delivery's triggers,
 *    and of all the outpost's triggers on the provider, as the outpost has
 *    them now.
 *    Then it dispatches each due trigger with new tokens.
 * 3. A dispatch whose container's image build hasn't finished waits
 *    for it. See `waitForBuild`. It isn't tried again while the deploy log
 *    says the build is queued or in progress, so it doesn't mint tokens
 *    for nothing.
 * 4. Posts a notice to the thread of each dispatch that fails, if the
 *    dispatch got as far as naming the conversation, and then has the
 *    channel show that the delivery's post is answered.
 */
export const advance = async (record: DeliveryRecord, store: RouterStore, now = Date.now()): Promise<number | undefined> => {
  if (record.events) {
    const { services = {} } = store.config;
    await sendEvents(record.events, (name) => services[name] && store.service?.(services[name]), now);
  }
  const due = record.dispatches.filter((d) => d.state === "pending" && (d.next ?? 0) <= now);
  const found = channels(store).find((c) => c.key === record.connection);
  if (due.length && !found) {
    for (const d of due) Object.assign(d, { state: "failed", error: `The hub has no channel for connection ${record.connection}.` });
  } else if (due.length && found) {
    const { entry, channel } = found;
    const outpost = await store.outpost(record.delivery.repo);
    if (!record.acknowledged) {
      const selectors = record.dispatches.flatMap((d) => {
        const trigger = outpost?.triggers?.[d.trigger];
        return trigger ? [trigger.match] : [];
      });
      const all = outpost ? selectorsOf(outpost, entry.provider, record.delivery) : [];
      await channel.acknowledge(record.delivery, selectors, all).catch((error) =>
        console.error(JSON.stringify({ delivery: record.id, state: "acknowledge failed", error: message(error) })),
      );
      record.acknowledged = true;
    }
    const name = record.connection.slice(entry.provider.length + 1);
    const repo = record.delivery.repo;
    await Promise.all(
      due.map(async (d) => {
        try {
          const waitingFor = d.since !== undefined ? outpost?.triggers?.[d.trigger]?.container : undefined;
          if (waitingFor && (await isBuilding(store, repo, waitingFor))) {
            await waitForBuild(d, waitingFor, repo, channel, store, now);
            return;
          }
          const building = await dispatch(
            {
              dispatch: d,
              id: record.id,
              key: record.connection,
              provider: entry.provider,
              name,
              channel,
              delivery: record.delivery,
              outpost,
              origin: record.origin,
            },
            store,
          );
          if (building) await waitForBuild(d, building, repo, channel, store, now);
          else d.state = "dispatched";
        } catch (error) {
          Object.assign(d, { state: "failed", error: message(error) });
          console.error(JSON.stringify({ run: d.run, trigger: d.trigger, error: d.error }));
          if (d.thread === undefined) return;
          try {
            await channel.reply(d.thread, failureNotice(d), d.waiting);
          } catch (error) {
            console.error(JSON.stringify({ run: d.run, state: "notice failed", error: message(error) }));
            return;
          }
          await answered(channel, record.delivery, d.run);
        }
      }),
    );
  }
  return nextTry(record, now);
};

const isBuilding = async (store: RouterStore, repo: string, container: string) => {
  const state = (await store.deploys?.build(repo, container))?.state;
  return state === "queued" || state === "in_progress";
};

/**
 * Has a dispatch wait for its container's image build, and try again
 * in `BUILD_POLL_MS`. The first time, it posts the waiting message to the
 * thread. Throws if the repo's last deploy says the build failed, or the
 * dispatch has waited `BUILD_WAIT_MS`.
 */
const waitForBuild = async (
  d: TriggerDispatch,
  container: string,
  repo: string,
  channel: RemoteChannel,
  store: RouterStore,
  now: number,
) => {
  const build = await store.deploys?.build(repo, container);
  if (build?.state === "failure" || build?.state === "cancelled") {
    const outcome = build.state === "failure" ? "failed" : "was cancelled";
    const details = [build.summary, build.url && `The build's log: ${build.url}`].filter(Boolean).join(" ");
    throw new Error(`The image build of container \`${container}\` ${outcome}.${details ? ` ${details}` : ""}`);
  }
  if (d.since !== undefined && now - d.since >= BUILD_WAIT_MS) {
    throw new Error(`The image build of container \`${container}\` didn't finish within ${BUILD_WAIT_MS / 3_600_000} hours.`);
  }
  d.next = now + BUILD_POLL_MS;
  if (d.since !== undefined) return;
  d.since = now;
  try {
    d.waiting = await channel.reply(d.thread, waitingNotice(container));
  } catch (error) {
    console.error(JSON.stringify({ run: d.run, state: "waiting notice failed", error: message(error) }));
  }
};

/**
 * Marks lost each dispatched run of the record whose last heartbeat in
 * `watches` is `LOST_AFTER_MS` old, or said that its container stopped
 * (see `lostAt`), and posts the lost notice in place of
 * the run's message. A run is watched from its first heartbeat, which the
 * outpost posts as soon as it takes the run, so the router doesn't mark
 * lost the runs of an outpost that sends no heartbeats. The notice has a
 * restart link, signed for the run, which works for `KEEP_DELIVERY_MS`, as
 * long as the inbox keeps the delivery. It changes `record`, which the
 * caller saves, and resolves to the runs to stop watching, to when to check
 * the others again, and to whether it marked a run lost.
 */
export const watch = async (record: DeliveryRecord, watches: Map<string, Watch>, store: RouterStore, now = Date.now()) => {
  const forget: string[] = [];
  let next: number | undefined;
  let lost = false;
  const channel = channels(store).find((c) => c.key === record.connection)?.channel;
  for (const [run, beat] of watches) {
    const d = record.dispatches.find((d) => d.run === run);
    if (!d || d.state === "failed" || d.state === "lost") {
      forget.push(run);
      continue;
    }
    if ("done" in beat) continue;
    const due = lostAt(beat);
    if (d.state !== "dispatched" || due > now) {
      next = Math.min(next ?? due, due);
      continue;
    }
    if (beat.stopped && (d.resumed ?? 0) < MAX_RESUMES) {
      await resume(d, run, beat, channel, now);
      forget.push(run);
      next = Math.min(next ?? d.next!, d.next!);
      continue;
    }
    Object.assign(d, { state: "lost", error: beat.stopped ? STOPPED_ERROR : LOST_ERROR });
    forget.push(run);
    lost = true;
    console.error(JSON.stringify({ run, trigger: d.trigger, state: "lost", heartbeat: beat.at }));
    if (!channel || d.thread === undefined) continue;
    try {
      const ticket = { connection: record.connection, delivery: record.id, run, expires: now + KEEP_DELIVERY_MS };
      const link = `${record.origin}${RESTART_PATH}?run=${encodeURIComponent(await signRestart(await store.rootKey(), ticket))}`;
      const posted = await channel.reply(d.thread, lostNotice(link, beat.stopped), beat.message ?? d.waiting);
      if (posted !== undefined) d.waiting = posted;
    } catch (error) {
      console.error(JSON.stringify({ run, state: "lost notice failed", error: message(error) }));
    }
  }
  return { forget, next, lost };
};

/**
 * Gives the run `run` of `d`, whose container stopped, a new run that the
 * router dispatches after `RESUME_DELAY_MS`. The runner saved the old run's
 * worktree and session before it said that the container stopped, so the
 * new run resumes them. The resuming notice replaces the run's message,
 * and the new run's first reply replaces the notice.
 */
const resume = async (d: TriggerDispatch, run: string, beat: { message?: string }, channel: RemoteChannel | undefined, now: number) => {
  if (channel && d.thread !== undefined) {
    try {
      const posted = await channel.reply(d.thread, resumingNotice, beat.message ?? d.waiting);
      if (posted !== undefined) d.waiting = posted;
    } catch (error) {
      console.error(JSON.stringify({ run, state: "resuming notice failed", error: message(error) }));
    }
  } else if (beat.message) {
    d.waiting = beat.message;
  }
  Object.assign(d, { state: "pending", run: crypto.randomUUID(), restarted: true, resumed: (d.resumed ?? 0) + 1, next: now + RESUME_DELAY_MS });
  delete d.since;
  delete d.error;
  console.log(JSON.stringify({ run, state: "resuming", next: d.run, resumed: d.resumed }));
};

type Dispatch = {
  dispatch: TriggerDispatch;
  /** The delivery's id in the inbox. */
  id: string;
  /** The delivery's connection, and its provider and name. */
  key: string;
  provider: string;
  name: string;
  channel: RemoteChannel;
  delivery: Delivery<unknown>;
  /** The repo's outpost config as it is now. */
  outpost: OutpostConfig | undefined;
  /** The router's origin, which the runner replies to. */
  origin: string;
};

/** The channel of the code host's connection, which mints repo tokens. */
const codeHostChannel = (store: RouterStore) => {
  const codeHost = store.config.codeHost;
  if (!codeHost) return undefined;
  const key = `${codeHost.provider}/${codeHost.connection}`;
  return { provider: codeHost.provider, channel: channels(store).find((c) => c.key === key)?.channel };
};

/**
 * The hub's token provider named `provider`, for a policy of `repo`'s
 * outpost. Throws if the hub doesn't have it, or it doesn't allow the repo.
 */
const tokenProvider = (store: RouterStore, provider: string, repo: string) => {
  const entry = store.config.tokenProviders?.[provider];
  const remote = entry && store.tokenProvider?.(entry.binding);
  if (!remote) throw new Error(`The hub has no token provider named ${provider}.`);
  if (!allowsRepo(entry.allowedRepos, repo)) throw new Error(`The hub's token provider ${provider} doesn't allow ${repo}.`);
  return remote;
};

/**
 * Mints a token for each of the container's policies, and a read-only token
 * for the clone. The code host's channel mints its own policies' tokens, and
 * the hub's token providers mint the others.
 */
export const mintTokens = async (store: RouterStore, outpost: OutpostConfig, repo: string, container: string): Promise<TokenResult> => {
  const codeHost = codeHostChannel(store);
  if (!codeHost?.channel) throw new Error("The hub has no code host whose channel mints tokens.");
  const entry = outpost.containers[container];
  if (!entry) throw new Error(`The outpost has no container ${container}.`);
  const tokens: Tokens = [];
  const providerTokens: ProviderTokens = [];
  for (const policy of entry.policies) {
    const policyEntry = outpost.policies[policy];
    if (!policyEntry) throw new Error(`The outpost has no policy ${policy}.`);
    if (policyEntry.provider !== codeHost.provider) {
      const token = await tokenProvider(store, policyEntry.provider, repo).token({ repo, policy, entry: policyEntry });
      providerTokens.push({ policy, token });
      continue;
    }
    const target = typeof policyEntry.repo === "string" ? policyEntry.repo : repo;
    const permissions = policyEntry.permissions as Record<string, "read" | "write">;
    tokens.push({ policy, repo: target, token: await codeHost.channel.token(target, permissions) });
  }
  return {
    tokens,
    cloneToken: await codeHost.channel.token(repo, { contents: "read" }),
    ...(providerTokens.length && { providerTokens }),
  };
};

/**
 * The session ID of the agent in the conversation, and where the run goes,
 * if the store keeps sessions. A store that fails only costs the run its
 * footer.
 */
const sessionOf = async (
  store: RouterStore,
  repo: string,
  conversation: string,
  agent: string,
  container: string,
  worktree: Run["worktree"],
) => {
  if (!store.sessions) return undefined;
  try {
    const place = { container, instance: instanceName(conversation, worktree) };
    return { id: (await assignSession(store.sessions, { repo, conversation, agent }, place)).id, ...place };
  } catch (error) {
    console.error(JSON.stringify({ repo, conversation, agent, state: "session failed", error: message(error) }));
    return undefined;
  }
};

/**
 * Starts one run of a matched trigger, and resolves to the run's container
 * if its image build hasn't finished. Throws if the run can't start.
 * 1. Checks that the outpost still has the trigger, and that it still
 *    matches the delivery and its author. Has the delivery's channel name
 *    the conversation.
 * 2. Has the deployer call the trigger's worktree function, if it has one.
 * 3. Gives the agent's session in the conversation its session ID, or
 *    keeps the one it has, and records the run's container and instance.
 *    Signs a ticket for reading and replying to the thread, and for the
 *    run's heartbeats, which names the session. The run's first reply
 *    replaces the thread's waiting message, if there is one.
 * 4. Mints a read-only token for the clone, and a token for each of the
 *    container's policies. Signs a ticket for new tokens.
 * 5. Hands the run to the deployer.
 */
const dispatch = async (d: Dispatch, store: RouterStore): Promise<string | undefined> => {
  const { delivery, outpost } = d;
  const { trigger: triggerId, run: runId, waiting } = d.dispatch;
  const repo = delivery.repo;
  const trigger = outpost?.triggers?.[triggerId];
  if (!outpost || !trigger) throw new Error(`The outpost of ${repo} no longer has the trigger \`${triggerId}\`.`);
  if (
    !listens(outpost, trigger, d.provider, d.name, delivery) ||
    (await d.channel.match(trigger.match, delivery, selectorsOf(outpost, d.provider, delivery)))?.result !== "allowed"
  ) {
    throw new Error(`The trigger \`${triggerId}\` no longer matches the event.`);
  }
  const conversation = await d.channel.conversation(delivery, { selector: trigger.match, agent: trigger.agent });
  d.dispatch.thread = conversation.thread;
  const { deployer } = store;
  if (!deployer) throw new Error("The hub has no deployer.");
  const container = outpost.containers[trigger.container];
  const agent = outpost.agents[trigger.agent];
  if (!container) throw new Error(`The outpost has no container ${trigger.container}.`);
  if (!agent) throw new Error(`The outpost has no agent ${trigger.agent}.`);

  let worktree: Run["worktree"];
  if (trigger.worktree) {
    const branch = await deployer.worktree(repo, triggerId, delivery.payload);
    if (branch !== undefined) {
      if (typeof branch !== "string" || !isBranchName(branch)) {
        throw new Error(`The worktree function of ${triggerId} returned ${JSON.stringify(branch)}, which isn't a branch name the runner can check out.`);
      }
      worktree = { branch, ...(trigger.worktree.base && { base: trigger.worktree.base }) };
    }
  }

  const session = await sessionOf(store, repo, conversation.id, trigger.agent, trigger.container, worktree);
  const ticket: ReplyTicket = {
    connection: d.key,
    thread: conversation.thread,
    delivery: d.id,
    run: runId,
    ...(session && { session: session.id, container: session.container, instance: session.instance }),
    expires: Date.now() + replyTtl(container.runTimeoutMs),
  };
  const rootKey = await store.rootKey();
  const signature = await signTicket(rootKey, ticket);
  const reply: Run["reply"] = { url: `${d.origin}/relay`, ticket, signature, heartbeat: `${d.origin}/heartbeat` };
  if (waiting) reply.message = { id: waiting, signature: await signMessage(rootKey, signature, waiting) };

  const minted = await mintTokens(store, outpost, repo, trigger.container);
  const tokenTicket = { repo, container: trigger.container, expires: Date.now() + replyTtl(container.runTimeoutMs) };
  const refresh = { url: `${d.origin}/tokens`, ticket: tokenTicket, signature: await signTokenTicket(rootKey, tokenTicket) };

  const result = await deployer.run({
    id: runId,
    repo,
    trigger: triggerId,
    container: trigger.container,
    runtimes: container.runtimes,
    files: container.files ?? {},
    ...(container.runTimeoutMs && { timeoutMs: container.runTimeoutMs }),
    ...(container.idleTimeoutMs && { idleTimeoutMs: container.idleTimeoutMs }),
    agent: { id: trigger.agent, ...agent },
    conversation: {
      id: conversation.id,
      ...(conversation.message && { message: conversation.message }),
      ...(conversation.event && { event: conversation.event }),
      ...(conversation.newSession && { newSession: true }),
      ...(conversation.compact && { compact: conversation.compact }),
      ...(conversation.channel && { channel: conversation.channel }),
      ...(conversation.context && { context: conversation.context }),
    },
    ...(worktree && { worktree }),
    ...(d.dispatch.restarted && { restarted: true }),
    ...minted,
    refresh,
    reply,
  });
  if (result === "building") return trigger.container;
  console.log(JSON.stringify({ run: runId, repo, trigger: triggerId, container: trigger.container, worktree }));
  return undefined;
};

/**
 * Reads a body that carries a reply ticket, checks the ticket's signature,
 * and finds the channel of the ticket's connection. Returns a response
 * instead if any step fails.
 */
const ticketed = async <T extends MessagesRequest>(request: Request, store: RouterStore) => {
  let body: T;
  try {
    body = (await request.json()) as T;
  } catch {
    return json(400, { error: "the body isn't JSON" });
  }
  const { ticket, signature } = body ?? {};
  if (!ticket || typeof signature !== "string") return json(400, { error: "the body needs ticket and signature" });
  const rootKey = await store.rootKey();
  if (!(await verifyTicket(rootKey, ticket, signature))) {
    return json(401, { error: "bad or expired ticket" });
  }
  const found = channels(store).find((c) => c.key === ticket.connection);
  if (!found) return json(404, { error: `no channel for connection ${ticket.connection}` });
  return { body, rootKey, channel: found.channel };
};

/** Has the channel show that a delivery's post is answered. A failure is only logged. */
const answered = (channel: RemoteChannel, delivery: Delivery<unknown>, run: string) =>
  channel
    .answered(delivery)
    .catch((error) => console.error(JSON.stringify({ run, state: "answered failed", error: message(error) })));

/**
 * Posts a container's reply, if the router signed its ticket, through the
 * channel of the ticket's connection. For a ticket that names a run:
 * 1. Answers 409 with `lost`, and posts nothing, if the run is lost, so a
 *    run that comes back doesn't replace the lost notice.
 * 2. With `done`, stops watching the run once the reply is posted, and has
 *    the channel show that the delivery's post is answered. A reply that
 *    the channel fails to post answers 502, so the runner tries it again,
 *    and leaves the run watched, so the lost notice replaces the run's last
 *    message if the runner gives up.
 * 3. Without `done`, counts the reply as a heartbeat that names the posted
 *    message, if a heartbeat started watching the run. A run that stops
 *    before its next heartbeat then still has its last reply replaced by
 *    the lost notice.
 * 4. With `silent`, posts nothing and deletes `message`, which holds the
 *    run's progress or the router's waiting message. If the channel can't
 *    delete it, it replaces it with `SILENT_NOTE`.
 * 5. With `done`, for a ticket that names a session, notes the runtime's
 *    session ID that the report has in the session's record, if the record
 *    still has the ticket's container and instance. If the relay has a
 *    report, it has the channel add the footer to the end of the reply,
 *    unless it's silent. The footer shows the ticket's container and
 *    instance. A skipped run's note has no report.
 */
const relay = async (request: Request, store: RouterStore) => {
  const found = await ticketed<Relay>(request, store);
  if (found instanceof Response) return found;
  const { body, rootKey, channel } = found;
  const { ticket, signature, text, message, done, silent } = body;
  const { delivery, run } = ticket;
  if (typeof text !== "string") return json(400, { error: "the body needs text" });
  if (ticket.job && run) {
    const accepted = await store.jobs?.signal(ticket.job, run, done === true
      ? { kind: "finish", report: body.report, text: text.slice(0, 1000) }
      : { kind: "heartbeat" });
    return accepted ? json(200, { ok: true }) : json(409, { lost: true });
  }
  if (message !== undefined && (typeof message?.id !== "string" || typeof message.signature !== "string")) {
    return json(400, { error: "the message needs id and signature" });
  }
  if (message && !(await verifyMessage(rootKey, signature, message))) {
    return json(401, { error: "bad message signature" });
  }
  const named = typeof delivery === "string" && typeof run === "string";
  const record = named ? await store.inbox.record(ticket.connection, delivery) : undefined;
  if (named && isLost(record, run)) {
    return json(409, { error: "the router marked the run lost", lost: true });
  }
  const session = done === true ? await sessionRecord(store, ticket, body.report) : undefined;
  const reported = body.report !== null && typeof body.report === "object";
  const footer = session && reported && silent !== true ? await footerOf(store, session, body.report, record, run, new URL(request.url).origin) : undefined;
  let id: string | undefined;
  try {
    id =
      silent === true
        ? await removeReply(channel, ticket.thread, message?.id, run)
        : await channel.reply(ticket.thread, text, message?.id, footer);
  } catch (error) {
    // The body's `message` shadows the helper that reads an error's message.
    const detail = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ run, state: "reply failed", done: done === true, error: detail }));
    return json(502, { error: detail });
  }
  const beat = done === true ? { done: true } : typeof id === "string" ? { message: id, reply: true } : undefined;
  if (named && beat) {
    // The reply is posted, so answer 200 even if the heartbeat or the answered call fails.
    await store.inbox.heartbeat(ticket.connection, delivery, run, beat).catch((error) => {
      console.error(JSON.stringify({ run, relay: "heartbeat failed", error: String(error) }));
    });
    if (done === true && record) await answered(channel, record.delivery, run);
  }
  const result: RelayResult = { ok: true };
  if (typeof id === "string") result.message = { id, signature: await signMessage(rootKey, signature, id) };
  return json(200, result);
};

/**
 * The ticket's session, at the container and instance that the run was
 * dispatched to, for the footer. The record notes the runtime's session ID
 * from the run's report, unless a later dispatch moved the session to
 * another instance. A store that fails only costs the reply its footer.
 */
const sessionRecord = async (store: RouterStore, ticket: ReplyTicket, report: RunReport | undefined): Promise<SessionRecord | undefined> => {
  const { session: id, container, instance } = ticket;
  if (!store.sessions || typeof id !== "string" || typeof container !== "string" || typeof instance !== "string") return undefined;
  const runtimeSession = typeof report?.sessionId === "string" ? report.sessionId : undefined;
  try {
    const record = await noteRuntimeSession(store.sessions, id, runtimeSession, { container, instance });
    return record && { ...record, container, instance };
  } catch (error) {
    console.error(JSON.stringify({ session: id, state: "session failed", error: message(error) }));
    return undefined;
  }
};

/**
 * The footer of a run's last reply. The router uses the current outpost
 * config for settings the CLI omitted and the trigger selector for the mention.
 */
const footerOf = async (
  store: RouterStore,
  session: SessionRecord,
  report: RunReport | undefined,
  record: DeliveryRecord | undefined,
  run: string | undefined,
  origin: string,
) => {
  const outpost = await store.outpost(session.repo).catch(() => undefined);
  const trigger = record?.dispatches.find((d) => d.run === run)?.trigger;
  const selector = trigger ? outpost?.triggers?.[trigger]?.match : undefined;
  const mention = (selector as { mention?: unknown } | undefined)?.mention;
  const resume = granted(store.config.operators, "sessions:resume", session.repo);
  const ssh = granted(store.config.operators, "containers:ssh", session.repo);
  return replyFooter({
    session,
    agent: outpost?.agents?.[session.agent],
    ...(typeof mention === "string" && { mention }),
    ...(report && typeof report === "object" && { report }),
    ...(resume && { resume: sessionUrl(origin, session.id) }),
    ...(ssh && { ssh: { container: Object.keys(outpost?.containers ?? {}).length > 1 } }),
  });
};

/** What replaces a silent run's message on a channel that can't delete it. */
const SILENT_NOTE = "> The agent read these messages and had nothing to add.";

/**
 * Deletes a silent run's message, if it has one. If the channel can't, it
 * replaces it with `SILENT_NOTE` and resolves to its id.
 */
const removeReply = async (channel: RemoteChannel, thread: unknown, posted: string | undefined, run: unknown) => {
  if (posted === undefined) return undefined;
  try {
    await channel.remove(thread, posted);
    return undefined;
  } catch (error) {
    console.error(JSON.stringify({ run, state: "remove failed", error: message(error) }));
    return channel.reply(thread, SILENT_NOTE, posted);
  }
};

/**
 * Answers a run's thread's messages, if the router signed its reply ticket.
 * The runner builds the agent's prompt from them when the run starts.
 */
const messages = async (request: Request, store: RouterStore) => {
  const found = await ticketed<MessagesRequest>(request, store);
  if (found instanceof Response) return found;
  if (found.body.ticket.job) return json(403, { error: "Jobs use the issue snapshot." });
  try {
    const result: MessagesResult = { messages: await found.channel.messages(found.body.ticket.thread) };
    return json(200, result);
  } catch (error) {
    return json(502, { error: message(error) });
  }
};

/**
 * Notes a run's heartbeat in the inbox, if the router signed its reply
 * ticket for a run. Answers `lost` if the run is lost, such as when a
 * restart replaced it with a new run.
 */
const heartbeat = async (request: Request, store: RouterStore) => {
  const found = await ticketed<Heartbeat>(request, store);
  if (found instanceof Response) return found;
  const { body, rootKey } = found;
  const { ticket, signature, message: posted, done, stopped } = body;
  if (ticket.job && ticket.run) {
    const accepted = await store.jobs?.signal(ticket.job, ticket.run, {
      kind: body.claim === true ? "claim" : stopped || done ? "lost" : "heartbeat",
    });
    return json(200, { ok: true, lost: !accepted });
  }
  if (typeof ticket.delivery !== "string" || typeof ticket.run !== "string") {
    return json(400, { error: "the ticket names no run" });
  }
  if (posted !== undefined && (typeof posted?.id !== "string" || typeof posted.signature !== "string")) {
    return json(400, { error: "the message needs id and signature" });
  }
  if (posted && !(await verifyMessage(rootKey, signature, posted))) {
    return json(401, { error: "bad message signature" });
  }
  const result = await store.inbox.heartbeat(ticket.connection, ticket.delivery, ticket.run, {
    ...(posted && { message: posted.id }),
    ...(done === true && { done: true }),
    ...(stopped === true && { stopped: true }),
  });
  if (result === "unknown") return json(404, { error: "the inbox has no such run" });
  const answer: HeartbeatResult = { ok: true, ...(result === "lost" && { lost: true }) };
  return json(200, answer);
};

/**
 * Mints a container's policy tokens again, if the router signed the
 * ticket. The tokens follow the outpost config that the repo has now. If
 * the request sets `clone`, it also mints a read-only token for the clone.
 */
const tokens = async (request: Request, store: RouterStore) => {
  let body: TokenRequest;
  try {
    body = (await request.json()) as TokenRequest;
  } catch {
    return json(400, { error: "the body isn't JSON" });
  }
  const { ticket, signature } = body ?? {};
  if (!ticket || typeof signature !== "string") return json(400, { error: "the body needs ticket and signature" });
  if (!(await verifyTokenTicket(await store.rootKey(), ticket, signature))) {
    return json(401, { error: "bad or expired ticket" });
  }
  const outpost = await store.outpost(ticket.repo);
  if (!outpost) return json(404, { error: `${ticket.repo} has no outpost` });
  if (!outpost.containers[ticket.container]) return json(404, { error: `the outpost has no container ${ticket.container}` });
  try {
    if (ticket.job) {
      const channel = codeHostChannel(store)?.channel;
      if (!channel) return json(503, { error: "The code host is unavailable." });
      return json(200, { tokens: [], cloneToken: await channel.token(ticket.repo, { contents: "read" }) });
    }
    const minted = await mintTokens(store, outpost, ticket.repo, ticket.container);
    return json(200, body.clone ? minted : minted.tokens);
  } catch (error) {
    return json(502, { error: message(error) });
  }
};

/**
 * Shows a container image's build on the commit it was built from, through
 * the code host's channel, and logs it as the container's latest build
 * unless it's a late report of an older build.
 */
const builds = async (request: Request, store: RouterStore) => {
  let body: BuildReportRequest;
  try {
    body = (await request.json()) as BuildReportRequest;
  } catch {
    return json(400, { error: "the body isn't JSON" });
  }
  const { report, signature } = body ?? {};
  if (!report || typeof signature !== "string") return json(400, { error: "the body needs report and signature" });
  if (!(await verifyBuildReport(await store.rootKey(), report, signature))) {
    return json(401, { error: "bad or expired signature" });
  }
  const channel = codeHostChannel(store)?.channel;
  if (!channel) return json(404, { error: "the hub has no code host" });
  const { repo, ref, container, state, url, summary } = report;
  const build: ContainerBuild = { state, ref, ...(url && { url }), ...(summary && { summary }), at: new Date().toISOString() };
  await logBuild(store, repo, container, build).catch((error) =>
    console.error(JSON.stringify({ repo, container, state: "build log failed", error: message(error) })),
  );
  try {
    await channel.writeCheck(repo, ref, { name: buildCheckName(container), state, ...(url && { url }), ...(summary && { summary }) });
  } catch (error) {
    return json(502, { error: message(error) });
  }
  return json(200, { ok: true });
};

const logBuild = async (store: RouterStore, repo: string, container: string, build: ContainerBuild) => {
  const log = store.deploys;
  if (!log) return;
  // A deploy that succeeds logs each build it starts as queued. A deploy that
  // fails may have started builds that it didn't log, so a report for the last
  // deploy's commit counts too. Any other report is a late one, of an older
  // build.
  const latest = await log.build(repo, container);
  if (latest && latest.ref !== build.ref && (await log.status(repo))?.ref !== build.ref) return;
  await log.putBuild(repo, container, build);
};

/** Writes a check, and logs a failure instead of throwing it. The App may not have the checks permission yet. */
const writeCheck = async (channel: RemoteChannel, repo: string, ref: string, check: BuildCheck) => {
  try {
    await channel.writeCheck(repo, ref, check);
  } catch (error) {
    console.error(JSON.stringify({ repo, ref, check: check.name, error: message(error) }));
  }
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Deploys one repo's outpost again:
 * 1. A repo that the hub can no longer read, or that the code host doesn't
 *    allow, loses its outpost.
 * 2. Otherwise the channel reads `.factory/`, `check` checks it, and the
 *    deployer evaluates and stores it. A config that fails the check isn't
 *    stored, so the outpost stays as it was.
 * 3. The channel shows the outcome on the repo, and a queued check on the
 *    commit for each container whose image started building. The deployer
 *    reports each build's progress to `/builds`.
 * 4. After a deploy that succeeds, the log drops the builds of containers
 *    that the outpost no longer has.
 * If reading `.factory/` or deploying it throws, or the check finds a problem
 * that a person can fix on a web page, this shows the error on the repo and
 * then throws it, so that the caller can retry.
 */
const redeploy = async (
  change: SourceChange,
  allow: RepoPattern[],
  channel: RemoteChannel,
  deployer: RemoteDeployer,
  store: RouterStore,
) => {
  const { repo } = change;
  let { ref } = change;
  const log = store.deploys;
  if (change.removed) {
    await deployer.remove(repo);
    await log?.remove(repo);
    return;
  }
  const at = () => new Date().toISOString();
  let status: FactoryStatus;
  let failure: { error: unknown } | undefined;
  if (!allowsRepo(allow, repo)) {
    await deployer.remove(repo);
    status = { state: "failed", error: `The hub doesn't serve ${repo}: the code host's allow list doesn't include it.`, at: at() };
  } else {
    try {
      const files = await channel.read(repo, FACTORY_DIR, ref);
      ref = files.ref;
      const { problem, warnings } = await check(repo, files, channel, deployer, store);
      if (problem) {
        status = { state: "failed", ref, ...problem, at: at() };
        if (problem.fix) failure = { error: new Error(problem.error) };
      } else {
        status = { ...(await deployer.deploy(repo, files)), ...(warnings.length && { warnings }) };
      }
    } catch (error) {
      failure = { error };
      status = { state: "failed", ref, error: message(error), at: at() };
    }
  }
  await log?.put(repo, status);
  await channel.writeStatus(repo, status);
  for (const container of status.builds ?? []) {
    if (!status.ref) continue;
    await log?.putBuild(repo, container, { state: "queued", ref: status.ref, at: status.at });
    await writeCheck(channel, repo, status.ref, { name: buildCheckName(container), state: "queued" });
  }
  if (log && status.state === "deployed") {
    const outpost = await store.outpost(repo);
    if (outpost) await log.pruneBuilds(repo, Object.keys(outpost.containers));
  }
  console.log(JSON.stringify({ repo, ...status }));
  if (failure) throw failure.error;
};

/** Checks the config in `files` with `checkOutpost`. A config that doesn't evaluate passes, since the deploy then fails with its error. */
const check = async (
  repo: string,
  { files }: SourceFiles,
  channel: RemoteChannel,
  deployer: RemoteDeployer,
  store: RouterStore,
): Promise<OutpostCheck> => {
  const { codeHost, connections = {} } = store.config;
  if (!deployer.evaluate || !codeHost || !("infra.ts" in files)) return { warnings: [] };
  let outpost: OutpostConfig;
  try {
    outpost = await deployer.evaluate(repo, files);
  } catch {
    return { warnings: [] };
  }
  return checkOutpost(repo, outpost, {
    connections: Object.keys(connections),
    codeHost: { provider: codeHost.provider, connection: codeHost.connection, issueRepos: codeHost.issueRepos, channel },
    tokenProvider: (provider) => tokenProvider(store, provider, repo),
  });
};

/** Deploys the outposts of the repos a delivery changed. Only the code host's connection reads repos. */
const source = async (
  key: string,
  changes: SourceChange[],
  channel: RemoteChannel,
  store: RouterStore,
) => {
  const codeHost = store.config.codeHost;
  if (!codeHost || `${codeHost.provider}/${codeHost.connection}` !== key) {
    return json(200, { ignored: "not the code host's connection" });
  }
  const { deployer } = store;
  if (!deployer) return json(200, { ignored: "no deployer" });
  if (store.queueDeploys) await store.queueDeploys(changes);
  else await later(store, redeployEach(changes, codeHost.allow ?? [], channel, deployer, store));
  return json(202, { connection: key, deploying: changes.map((c) => c.repo) });
};

/** Runs `task` after the response where the platform allows it, or else waits for it. */
const later = async (store: RouterStore, task: Promise<void>) => {
  if (store.background) store.background(task);
  else await task;
};

/** Deploys each change one at a time. */
const redeployEach = async (
  changes: SourceChange[],
  allow: RepoPattern[],
  channel: RemoteChannel,
  deployer: RemoteDeployer,
  store: RouterStore,
) => {
  for (const change of changes) {
    try {
      await redeploy(change, allow, channel, deployer, store);
    } catch (error) {
      console.error(JSON.stringify({ repo: change.repo, error: message(error) }));
    }
  }
};

/**
 * Deploys one repo's outpost again, as a source change through the code
 * host's channel would. Throws if the deploy should be retried. A config
 * that's at fault doesn't throw.
 */
export const redeployRepo = async (change: SourceChange, store: RouterStore) => {
  const codeHost = store.config.codeHost;
  const channel = codeHostChannel(store)?.channel;
  const { deployer } = store;
  if (!codeHost || !channel || !deployer) return;
  await redeploy(change, codeHost.allow ?? [], channel, deployer, store);
};

/**
 * Deploys every repo again:
 * 1. Has the code host's channel list the repos that the hub can read, and
 *    keeps those that the code host's allow list includes.
 * 2. Deploys each of them again from its default branch, through
 *    `queueDeploys` if the store has it, or else one at a time.
 * 3. Removes the outposts of the other deployed repos.
 */
const syncRepos = async (store: RouterStore) => {
  const codeHost = store.config.codeHost;
  const channel = codeHostChannel(store)?.channel;
  const { deployer } = store;
  if (!codeHost || !channel || !deployer) return;
  const allow = codeHost.allow ?? [];
  const deploying = (await channel.repos()).filter((repo) => allowsRepo(allow, repo));
  const kept = new Set(deploying.map((repo) => repo.toLowerCase()));
  const deployed = (await store.deploys?.repos()) ?? [];
  const removing = deployed.filter((repo) => !kept.has(repo.toLowerCase()));
  console.log(JSON.stringify({ sync: { deploying, removing } }));
  const changes: SourceChange[] = [...deploying.map((repo) => ({ repo })), ...removing.map((repo) => ({ repo, removed: true }))];
  if (store.queueDeploys) await store.queueDeploys(changes);
  else await redeployEach(changes, allow, channel, deployer, store);
};

/**
 * Handles the sync that deploy sends after it deploys the hub:
 * 1. Checks that the request was signed with the sync key.
 * 2. Has each connection's channel set up its platform side, pointing it
 *    at this router, and answers with each one's outcome.
 * 3. Deploys every repo again with `syncRepos`, after the response.
 */
const sync = async (request: Request, store: RouterStore) => {
  const syncKey = await store.syncKey?.();
  if (!syncKey) return json(501, { error: "the router has no sync key" });
  const { origin } = new URL(request.url);
  if (!(await verifySync(syncKey, request.headers.get(SYNC_HEADER) ?? "", origin))) {
    return json(401, { error: "the sync request isn't signed with the sync key" });
  }
  const results: Record<string, string> = {};
  for (const { key, channel } of channels(store)) {
    try {
      await channel.sync(`${origin}${webhookPath(key)}`);
      results[key] = "ok";
    } catch (error) {
      results[key] = error instanceof Error ? error.message : String(error);
    }
  }
  await later(
    store,
    syncRepos(store).catch((error) => console.error(JSON.stringify({ sync: "failed", error: message(error) }))),
  );
  const failed = Object.values(results).some((r) => r !== "ok");
  return json(failed ? 502 : 200, { connections: results });
};

export const escapeHtml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** A page for a person's browser, with one paragraph of text. */
export const page = (status: number, text: string) =>
  new Response(`<!doctype html><meta charset="utf-8"><title>Notation Factory</title><p>${escapeHtml(text)}</p>`, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  });

/** The ticket of a restart link's token, and the channel of its connection, or a page that says why there's none. */
const restartTicket = async (token: string, store: RouterStore) => {
  const ticket = token ? await verifyRestart(await store.rootKey(), token) : undefined;
  if (!ticket) return page(401, "This restart link isn't valid, or it has expired.");
  const channel = channels(store).find((c) => c.key === ticket.connection)?.channel;
  if (!channel) return page(404, `The hub has no channel for connection ${ticket.connection}.`);
  return { ticket, channel };
};

/** The delivery of a restart link's ticket, and its dispatch, if that dispatch is still the lost run. */
const lostRun = async (ticket: RestartTicket, store: RouterStore) => {
  const record = await store.inbox.record(ticket.connection, ticket.delivery);
  const dispatch = record?.dispatches.find((d) => d.run === ticket.run);
  return record && dispatch?.state === "lost" ? { record, dispatch } : undefined;
};

const NOT_LOST = "This run isn't lost any more. Someone may have restarted it already.";

/**
 * Sends the browser to the sign-in page of the lost run's channel, which
 * sends it to the callback with the link's token as the state, if the run
 * is still lost.
 */
const restartLink = async (request: Request, store: RouterStore) => {
  const url = new URL(request.url);
  const token = url.searchParams.get("run") ?? "";
  const found = await restartTicket(token, store);
  if (found instanceof Response) return found;
  if (!(await lostRun(found.ticket, store))) return page(409, NOT_LOST);
  try {
    const location = await found.channel.signInUrl(token, `${url.origin}${RESTART_CALLBACK_PATH}`);
    return new Response(null, { status: 302, headers: { location } });
  } catch (error) {
    return page(502, `Factory couldn't start the sign-in: ${message(error)}`);
  }
};

/**
 * Restarts a lost run for the person who signed in:
 * 1. Checks the restart link's token, which comes back as the sign-in's state.
 * 2. Has the channel of the token's connection sign the person in with the code.
 * 3. Finds the lost run in the inbox, and its trigger in the outpost config
 *    that the repo has now.
 * 4. Has the channel check that the trigger's `from` lets the person start a run.
 * 5. Replaces the lost notice with a notice that says the run is
 *    restarting, so the thread shows it when the browser gets there.
 * 6. Has the inbox dispatch the run again, as a new run, and redirects the
 *    browser to the delivery's post, or to a page that says so if the
 *    delivery has no `url`.
 */
const restartCallback = async (request: Request, store: RouterStore) => {
  const url = new URL(request.url);
  const found = await restartTicket(url.searchParams.get("state") ?? "", store);
  if (found instanceof Response) return found;
  const { ticket, channel } = found;
  const code = url.searchParams.get("code");
  if (!code) return page(400, "The sign-in returned no code.");
  let person: Operator;
  try {
    person = await channel.signIn(code, `${url.origin}${RESTART_CALLBACK_PATH}`);
  } catch (error) {
    return page(401, `Signing in failed: ${message(error)}`);
  }
  const lost = await lostRun(ticket, store);
  if (!lost) return page(409, NOT_LOST);
  const { record, dispatch } = lost;
  const trigger = (await store.outpost(record.delivery.repo))?.triggers?.[dispatch.trigger];
  if (!trigger) return page(404, `The outpost of ${record.delivery.repo} no longer has the trigger ${dispatch.trigger}.`);
  let allowed: boolean;
  try {
    allowed = await channel.canTrigger(trigger.match, record.delivery, person);
  } catch (error) {
    return page(502, `Factory couldn't check who may trigger the agent: ${message(error)}`);
  }
  if (!allowed) return page(403, `${person.login} may not trigger this agent, so the run wasn't restarted.`);
  // Posted before the restart, so the new run's first reply can't be replaced by it.
  if (dispatch.thread !== undefined) {
    await channel.reply(dispatch.thread, restartingNotice, dispatch.waiting).catch((error) => {
      console.error(JSON.stringify({ run: ticket.run, state: "restarting notice failed", error: message(error) }));
    });
  }
  if (!(await store.inbox.restart(ticket.connection, ticket.delivery, ticket.run, url.origin))) return page(409, NOT_LOST);
  console.log(JSON.stringify({ run: ticket.run, delivery: ticket.delivery, state: "restarted", by: person.login, id: person.id }));
  const location = record.delivery.url ?? `${url.origin}${RESTARTED_PATH}`;
  return new Response(null, { status: 303, headers: { location } });
};

/** Reads a JSON object body, or answers 400. */
const readJson = async <T>(request: Request): Promise<T | Response> => {
  try {
    const body = (await request.json()) as T;
    if (body && typeof body === "object") return body;
  } catch {}
  return json(400, { error: "the body isn't a JSON object" });
};

/** The channel that signs people in, for an operator auth that signs in through a connection's platform. */
export const signInChannel = (store: RouterStore) => {
  const operators = store.config.operators;
  if (!operators) return json(404, { error: "the hub has no operator auth" });
  // Only GitHub sign-in is built.
  if (operators.provider !== "github") {
    return json(501, { error: `the router can't sign operators in with ${operators.provider} yet` });
  }
  const key = `${operators.provider}/${operators.connection}`;
  const channel = channels(store).find((c) => c.key === key)?.channel;
  if (!channel) return json(404, { error: `no channel for connection ${key}` });
  return channel;
};

/** Answers the page that signs a person in, which sends their browser back to the CLI's callback. */
const signIn = async (request: Request, store: RouterStore) => {
  const body = await readJson<SignInRequest>(request);
  if (body instanceof Response) return body;
  if (typeof body.state !== "string") return json(400, { error: "the body needs state" });
  const channel = signInChannel(store);
  if (channel instanceof Response) return channel;
  try {
    const result: SignInResult = { url: await channel.signInUrl(body.state) };
    return json(200, result);
  } catch (error) {
    return json(502, { error: message(error) });
  }
};

/**
 * Exchanges a sign-in code for an admin session. Anyone who can sign in to
 * the platform gets one. Each request with it is checked against the roles.
 */
const session = async (request: Request, store: RouterStore) => {
  const body = await readJson<SessionRequest>(request);
  if (body instanceof Response) return body;
  if (typeof body.code !== "string") return json(400, { error: "the body needs code" });
  const channel = signInChannel(store);
  if (channel instanceof Response) return channel;
  let operator: Operator;
  try {
    operator = await channel.signIn(body.code);
  } catch (error) {
    return json(401, { error: message(error) });
  }
  const expires = Date.now() + SESSION_TTL_MS;
  const session = await signSession(await store.rootKey(), { ...operator, expires });
  const result: SessionResult = { session, operator: operator.login, expires };
  console.log(JSON.stringify({ operator: operator.login, id: operator.id, state: "signed in" }));
  return json(200, result);
};

/** The person of the request's admin session, and the channel that checks their roles, or a 401. */
export const signedIn = async (request: Request, store: RouterStore) => {
  const header = request.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  const found = token ? await verifySession(await store.rootKey(), token) : undefined;
  if (!found) return json(401, { error: "sign in to the hub" });
  const channel = signInChannel(store);
  if (channel instanceof Response) return channel;
  return { person: { login: found.login, id: found.id }, channel };
};

/** Signed in, as `signedIn` finds them. */
export type SignedIn = { person: Operator; channel: RemoteChannel };

/**
 * The repos among `repos` where the signed-in person has `permission`, as
 * `allowedRepos` finds them, or a 502 if the platform can't say.
 */
const allowedFor = async (store: RouterStore, { person, channel }: SignedIn, permission: AccessPermission, repos: string[]) => {
  try {
    return await allowedRepos(store.config.operators, channel, person, permission, repos);
  } catch (error) {
    return json(502, { error: `the hub couldn't check ${person.login}'s roles: ${message(error)}` });
  }
};

/**
 * The person, if a role lets them do `permission` on `repo`. Otherwise a
 * response: 403 without the permission, and 502 if the platform can't say.
 */
export const permitted = async (store: RouterStore, found: SignedIn, permission: AccessPermission, repo: string) => {
  const allowed = await allowedFor(store, found, permission, [repo]);
  if (allowed instanceof Response) return allowed;
  if (!allowed.length) return json(403, { error: `no role lets ${found.person.login} use ${permission} on ${repo}` });
  return found.person;
};

/**
 * The person of the request's admin session, if a role lets them do
 * `permission` on `repo`. Otherwise a response: 401 without a good session,
 * 403 without the permission, and 502 if the platform can't say.
 */
export const authorize = async (request: Request, store: RouterStore, permission: AccessPermission, repo: string) => {
  const found = await signedIn(request, store);
  if (found instanceof Response) return found;
  return permitted(store, found, permission, repo);
};

/** Lists the last deploy, and the containers' latest builds, of each repo where the person has `deploys:read`. */
const listRepos = async (store: RouterStore, found: SignedIn) => {
  if (!store.deploys) return json(501, { error: "the router keeps no deploys" });
  const repos = await store.deploys.list();
  const allowed = await allowedFor(store, found, "deploys:read", repos.map((r) => r.repo));
  if (allowed instanceof Response) return allowed;
  const result: ReposResult = { repos: repos.filter((r) => allowed.includes(r.repo)) };
  result.repos.sort((a, b) => a.repo.localeCompare(b.repo));
  return json(200, result);
};

/** Lists the failed deliveries of the repos where the person has `deliveries:read`. */
const listDeliveries = async (store: RouterStore, found: SignedIn) => {
  const failed = await store.inbox.failed();
  const allowed = await allowedFor(store, found, "deliveries:read", failed.map((d) => d.repo));
  if (allowed instanceof Response) return allowed;
  const result: DeliveriesResult = { failed: failed.filter((d) => allowed.includes(d.repo)) };
  result.failed.sort((a, b) => a.received - b.received);
  return json(200, result);
};

/**
 * Replays one failed delivery, or every one of the repos where the person
 * has `deliveries:replay`. A named delivery that isn't failed, or that the
 * person may not replay, is skipped. Runs reply to this router's origin.
 */
const replay = async (request: Request, store: RouterStore, found: SignedIn) => {
  const body = await readJson<ReplayRequest>(request);
  if (body instanceof Response) return body;
  const { inbox } = store;
  if ((body.connection === undefined) !== (body.id === undefined)) {
    return json(400, { error: "name both connection and id, or neither" });
  }
  const failed = await inbox.failed();
  const allowed = await allowedFor(store, found, "deliveries:replay", failed.map((d) => d.repo));
  if (allowed instanceof Response) return allowed;
  let targets = failed.filter((d) => allowed.includes(d.repo));
  const result: ReplayResult = { replayed: [], skipped: [] };
  if (body.connection !== undefined && body.id !== undefined) {
    const { connection, id } = body;
    targets = targets.filter((d) => d.connection === connection && d.id === id);
    if (!targets.length) result.skipped.push({ connection, id });
  }
  const { origin } = new URL(request.url);
  for (const { connection, id } of targets) {
    const replayed = await inbox.replay(connection, id, origin);
    result[replayed ? "replayed" : "skipped"].push({ connection, id });
  }
  console.log(JSON.stringify({ operator: found.person.login, ...result }));
  return json(200, result);
};

/** Pauses or resumes the jobs of an issue or a repo where the person has `jobs:pause`. */
const switchRepoJobs = async (request: Request, paused: boolean, store: RouterStore, found: SignedIn) => {
  const body = await readJson<JobsRequest>(request);
  if (body instanceof Response) return body;
  const { repo, issue } = body;
  if (typeof repo !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(repo)) return json(400, { error: "the body needs repo, as owner/name" });
  if (issue !== undefined && (!Number.isSafeInteger(issue) || issue < 1)) return json(400, { error: "issue must be an issue's number" });
  const person = await permitted(store, found, "jobs:pause", repo);
  if (person instanceof Response) return person;
  if (!store.jobs) return json(501, { error: "the hub has no job queue" });
  // Jobs that were paused before their outpost was removed can still be resumed, which ends them.
  if (paused && !(await store.outpost(repo))) return json(404, { error: `The hub has no outpost for ${repo}.` });
  const jobs = await store.jobs.pause(repo, { paused, ...(issue !== undefined && { issue }) });
  console.log(JSON.stringify({ operator: person.login, repo, issue, state: paused ? "paused" : "resumed" }));
  return json(200, { jobs: jobs ?? [] } satisfies JobsResult);
};

/**
 * The routes under `/admin/`. Signing in needs no session. The others need
 * an admin session, and check its person's roles. `containerRoutes` has the
 * routes for containers and sessions.
 */
const admin = async (request: Request, route: string, store: RouterStore) => {
  const { method } = request;
  if (method === "POST" && route === "sign-in") return signIn(request, store);
  if (method === "POST" && route === "session") return session(request, store);
  const routed = containerRoutes(request, route, store);
  if (routed) return routed;
  const found = await signedIn(request, store);
  if (found instanceof Response) return found;
  if (method === "GET" && route === "repos") return listRepos(store, found);
  if (method === "GET" && route === "deliveries") return listDeliveries(store, found);
  if (method === "POST" && route === "replay") return replay(request, store, found);
  if (method === "POST" && (route === "jobs/pause" || route === "jobs/resume")) {
    return switchRepoJobs(request, route === "jobs/pause", store, found);
  }
  return json(404, { error: "not found" });
};

/**
 * The router's routes. `POST /sync` takes requests that deploy signed with
 * the sync key. `POST /relay`, `POST /messages`, `POST /heartbeat`
 * and `POST /tokens` take tickets that the router signed when it started a
 * run. `POST /builds` takes reports that the deployer signed. The routes
 * under `/admin/` check the signed-in person against the roles. `GET /restart`, `GET
 * /restart/callback` and `GET /restart/started` are the pages of a lost
 * run's restart link, which the router signed. `GET /s/<id>` is a session's
 * page, which says how to resume it.
 */
export const handle = (request: Request, store: RouterStore) => {
  const { pathname } = new URL(request.url);
  if (request.method === "POST" && pathname.startsWith("/webhook/")) {
    return webhook(request, pathname.slice("/webhook/".length), store);
  }
  if (request.method === "POST" && pathname === "/relay") {
    return relay(request, store);
  }
  if (request.method === "POST" && pathname === "/messages") {
    return messages(request, store);
  }
  if (request.method === "POST" && pathname === "/heartbeat") {
    return heartbeat(request, store);
  }
  if (request.method === "POST" && pathname === "/tokens") {
    return tokens(request, store);
  }
  if (request.method === "POST" && pathname === "/builds") {
    return builds(request, store);
  }
  if (request.method === "POST" && pathname === "/sync") {
    return sync(request, store);
  }
  if (request.method === "GET" && pathname === RESTART_PATH) {
    return restartLink(request, store);
  }
  if (request.method === "GET" && pathname === RESTART_CALLBACK_PATH) {
    return restartCallback(request, store);
  }
  if (request.method === "GET" && pathname === RESTARTED_PATH) {
    return Promise.resolve(page(200, "The run is starting again. Its replies will show on the thread."));
  }
  if (pathname.startsWith("/admin/")) {
    return admin(request, pathname.slice("/admin/".length), store);
  }
  if (request.method === "GET" && pathname.startsWith(SESSION_PATH)) {
    return Promise.resolve(sessionPage(request));
  }
  return Promise.resolve(json(404, { error: "not found" }));
};

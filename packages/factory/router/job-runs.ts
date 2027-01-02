import type { Signal } from "../jobs/index.ts";
import { Refusal, type RunRequest } from "../jobs/ports.ts";
import type { RouterStore } from "./handle.ts";
import { allowsRepo, issueRepo as allowedIssueRepo } from "../lib/repos.ts";
import { type JobRequest, type JobSignal, MAX_NOTES, shorten } from "./jobs.ts";
import { jobSecrets } from "./saved-jobs.ts";
import { replyTtl, type Run, signTicket, signTokenTicket } from "./run.ts";

/** What the hub keeps about a job with a durable workflow, to start its runners. */
export type JobSettings = Pick<JobRequest, "connection" | "origin" | "name" | "agents" | "container" | "containers">;

// Allow an hour of clock skew on a weekly limit. A bad date would otherwise block every repo on the hub.
const MAX_USAGE_WAIT_MS = (7 * 24 + 1) * 60 * 60_000;

/** The outpost's current config and its entry of the job. Throws a `Refusal` if the hub or the outpost no longer allow the job. */
export const currentJob = async (repo: string, { connection, name }: JobSettings, store: RouterStore) => {
  const host = store.config.codeHost;
  const outpost = await store.outpost(repo);
  const entry = outpost?.jobs?.[name];
  if (!host || connection !== `${host.provider}/${host.connection}` || !allowsRepo(host.allow, repo) || !entry) {
    throw new Refusal("The repository or the job is no longer configured.");
  }
  return { outpost, entry };
};

/** The container that a run uses, with the settings from when the job was queued. */
const containerOf = ({ container, containers = {} }: JobSettings, id = container.id): JobSettings["container"] => {
  if (id === container.id) return container;
  if (!Object.hasOwn(containers, id)) throw new Refusal(`The outpost had no container ${id} when the job was queued.`);
  return { ...containers[id], id };
};

/** Hands an agent or a command of a job to its container. Throws if the container can't take it yet. */
export const startRun = async (request: RunRequest, store: RouterStore) => {
  const { id, repo, issue, name, base, candidate, secrets, command, env, edit, verdicts, context, notes, resume } = request;
  const { connection, origin, name: job, agents } = request.settings as JobSettings;
  if (!store.deployer) throw new Error("The hub has no deployer.");
  const { outpost, entry } = await currentJob(repo, request.settings as JobSettings, store);
  const granted = jobSecrets(entry);
  const revoked = secrets.filter((secret) => !granted.includes(secret));
  if (revoked.length) throw new Refusal(`The job no longer grants ${revoked.join(", ")} to ${name}.`);
  const container = containerOf(request.settings as JobSettings, request.container);
  const runtimes = outpost.containers[container.id]?.runtimes;
  if (!runtimes) throw new Refusal(`The outpost has no container ${container.id}.`);
  const agent = request.agent !== undefined && Object.hasOwn(agents, request.agent) ? agents[request.agent] : undefined;
  if (request.agent !== undefined && !agent) throw new Refusal(`The outpost has no agent ${request.agent}.`);
  if (agent && !runtimes.includes(agent.runtime)) {
    throw new Refusal(`The container ${container.id} doesn't list the runtime ${agent.runtime}, which ${name} needs.`);
  }
  const channel = store.channel(store.config.connections?.[connection]?.channel ?? "");
  if (!channel) throw new Error(`The hub has no channel for ${connection}.`);
  const key = await store.rootKey();
  const expires = Date.now() + replyTtl(container.runTimeoutMs);
  const ticket = { connection, run: id, job: repo, thread: { repo, issue: issue.number }, expires };
  const refresh = { repo, container: container.id, job: true, expires };
  const run: Run = {
    id, repo, trigger: job, container: container.id,
    // A command gets only the secrets that it asks for, and no agent's account.
    runtimes: agent ? [agent.runtime] : [],
    files: container.files ?? {}, timeoutMs: container.runTimeoutMs, idleTimeoutMs: container.idleTimeoutMs,
    // The outpost Worker waits for an image with the agent's runtime. A command names one too, and doesn't use it.
    agent: agent ? { ...agent, id: request.agent! } : { id: name, runtime: runtimes[0] ?? "" },
    conversation: { id: `job-${resume?.origin ?? id}` },
    job: {
      name, secrets, issue, base, ...(candidate && { candidate }), ...(resume && { resume }),
      ...(command === undefined ? { context } : { command: { script: command, ...(env && { env }) } }),
      ...(notes && { notes }),
      ...(edit && { edit: true }),
      ...(verdicts && { verdicts }),
    },
    cloneToken: await channel.token(repo, { contents: "read" }), tokens: [],
    reply: { url: `${origin}/relay`, ticket, signature: await signTicket(key, ticket), heartbeat: `${origin}/heartbeat` },
    refresh: { url: `${origin}/tokens`, ticket: refresh, signature: await signTokenTicket(key, refresh) },
  };
  const result = await store.deployer.run(run);
  if (result === "outdated") throw new Error(`The Worker of container ${container.id} is from an older version of Factory. Deploy the outpost again.`);
  if (result === "building") {
    const build = await store.deploys?.build(repo, container.id);
    if (build?.state === "failure" || build?.state === "cancelled") throw new Refusal(`The build for ${container.id} failed. ${build.url ?? ""}`);
  }
  if (result !== "queued") throw new Error(`The image for ${container.id} did not finish building.`);
};

/** The name of the repo `to`, if the outpost's current config and the hub both let the job create issues in it. */
export const issueTarget = async (repo: string, { name }: JobSettings, to: string, store: RouterStore) => {
  const declared = (await store.outpost(repo))?.jobs?.[name]?.issueRepos ?? [];
  if (!declared.some((each) => each.toLowerCase() === to.toLowerCase())) {
    throw new Refusal(`Add ${to} to the issueRepos of job ${name}, so that it can create issues there.`);
  }
  const target = allowedIssueRepo(store.config.codeHost?.issueRepos, repo, to);
  if (!target) throw new Refusal(`The hub doesn't let ${repo} create issues in ${to}. Add it to the issueRepos of the hub's code host.`);
  return target;
};

/** Turns a runner's signal into the one that the durable jobs take. A runner can send anything in its report. */
export const runSignal = (event: JobSignal, now = Date.now()): Signal => {
  if (event.kind !== "finish") return event;
  const { report } = event;
  // The outpost sends this when no runner could start.
  if (!report) return { kind: "lost", unclaimed: true, reason: event.text.slice(0, 1000) };
  const { usageLimit, sessionId } = report;
  const session = typeof sessionId === "string" && { sessionId };
  // The runner reports a run that failed, such as an agent that crashed, without a result.
  if (!report.job && !report.command && !usageLimit) {
    return { kind: "lost", reason: event.text.slice(0, 1000), ...(report.timedOut === true && { saved: { ...session } }) };
  }
  const commit = typeof report.commit === "string" ? report.commit : "";
  // A report with a wrong type has no result, so the step fails.
  const job = typeof report.job?.verdict === "string" && typeof report.job.summary === "string" ? report.job : undefined;
  const command = typeof report.command?.stdout === "string" && typeof report.command.stderr === "string" ? report.command : undefined;
  const files = Array.isArray(report.files) && report.files.every((file) =>
    typeof file?.path === "string" && typeof file.mode === "string" && (file.content === null || typeof file.content === "string")) ? report.files : undefined;
  const resetsAt = usageLimit?.resetsAt;
  const known = Number.isSafeInteger(resetsAt) && resetsAt! > now && resetsAt! <= now + MAX_USAGE_WAIT_MS;
  return {
    kind: "finish",
    report: {
      commit,
      ...(job && { verdict: job.verdict, summary: shorten(job.summary) }),
      ...(typeof job?.notes === "string" && { notes: shorten(job.notes.trim(), MAX_NOTES, "notes") }),
      ...(command && { command: { code: Number.isInteger(command.code) ? command.code : null, stdout: command.stdout, stderr: command.stderr } }),
      ...(files && { files }),
      ...(usageLimit && !report.job && !report.command && { usageLimit: known ? { resetsAt } : {} }),
      ...session,
    },
  };
};

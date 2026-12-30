import type { BaseCommit, CheckResults, JobContext, PullRequest, Review, Workflow } from "../contracts/job.ts";
import type { Agent, ContainerContract } from "../contracts/outpost.ts";

// This workflow uses only what `JobContext` gives to every workflow. Copy it into a repo's `.factory/` to change it.

export type NodeRef = { readonly id: string };
export type NodeOptions = {
  agent: Agent;
  /** Names of outpost secrets that the agent and the check get. The job's `secrets` must list them. */
  secrets?: string[];
  /** Runs in a clean checkout before the agent starts, and prints a JSON array of test names and statuses. */
  check?: string;
  /** The container for the agent and the check. The default is the job's `container`. It needs the agent's runtime. */
  container?: ContainerContract;
  /** A container for the check only, which doesn't need a runtime. */
  checkContainer?: ContainerContract;
};
export type DeclareNode = {
  (id: string, options: NodeOptions): NodeRef;
  (id: string, dependencies: NodeRef[], options: NodeOptions): NodeRef;
};
export type PullRequestOptions = {
  /** Declares the agents in order. The first one builds, and the returned one signs off the work. */
  workflow: (node: DeclareNode) => NodeRef;
  /** GitHub Actions checks that must succeed before and after the sign-off. */
  requiredChecks?: string[];
  /** How many jobs build at the same time, from 1 to 10. The default is 1. Reviews and merges always take turns. */
  maxParallel?: number;
  /** Creates an issue in another repo after the merge, with notes that the builder wrote. */
  followUp?: FollowUp;
};

export type FollowUp = {
  /** The repo, as `owner/name`. The job's `issueRepos` and the hub must allow it. */
  repo: string;
  /** The start of the issue's title. The name of the pull request follows it. */
  title: string;
  /** Tells the builder what to note, such as "Facts about the API that its docs don't mention". Without notes, there's no issue. */
  notes: string;
};

export type WorkflowNode = NodeOptions & { id: string; needs: string[] };
/** A node as JSON, with its agent's ID. */
export type SavedNode = Omit<WorkflowNode, "agent" | "container" | "checkContainer"> & { agent: string };

type Test = { name: string; status: "passed" | "failed" | "skipped" };
type Result = Omit<Review, "step"> & { tests?: Test[] };

const MAX_REPAIRS = 3;
const MAX_UPDATES = 10;
const TASK = "Implement the issue, or fix the findings in the existing implementation.";

const KEEP_NOTES = "The context has the notes of the earlier builds of this change as `notes`. Your notes replace them, so repeat the ones that are still right.";

const isName = (name: string) => /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(name) && !Object.hasOwn(Object.prototype, name);

// The config runs without a type check, so a node can have any value as its container.
const isContainer = (value: Partial<ContainerContract> | null) => typeof value?.id === "string" && Array.isArray(value.runtimes);
const hasRuntime = (container: ContainerContract, agent: Agent) => container.runtimes.some(({ id }) => id === agent.runtime.id);

/** Calls `workflow` and checks that its nodes lead from the builder to the sign-off. */
export const declareNodes = (workflow: PullRequestOptions["workflow"]) => {
  const nodes: WorkflowNode[] = [];
  const refs = new Set<NodeRef>();
  const end = workflow((id: string, input: NodeOptions | NodeRef[], options?: NodeOptions) => {
    const dependencies = Array.isArray(input) ? input : [];
    const { agent, secrets, check, container, checkContainer } = Array.isArray(input) ? options! : input;
    if (!isName(id) || nodes.some((node) => node.id === id)) throw new Error(`Invalid or repeated node ${id}`);
    if (dependencies.some((ref) => !refs.has(ref)) || new Set(dependencies).size !== dependencies.length) {
      throw new Error(`Node ${id} must depend on distinct earlier nodes`);
    }
    if (nodes.length && !dependencies.length) throw new Error(`Node ${id} must depend on an earlier node, since only the builder comes first`);
    if (check !== undefined && (!check.trim() || !dependencies.length)) throw new Error(`Invalid check on node ${id}`);
    if ([container, checkContainer].some((value) => value !== undefined && !isContainer(value))) {
      throw new Error(`Node ${id} needs a Container as its container or checkContainer`);
    }
    if (container && !hasRuntime(container, agent)) throw new Error(`Node ${id} needs runtime ${agent.runtime.id} in container ${container.id}`);
    if (checkContainer && check === undefined) throw new Error(`Node ${id} has a checkContainer but no check`);
    nodes.push({ id, needs: dependencies.map((ref) => ref.id), agent, secrets, check, container, checkContainer });
    const ref = Object.freeze({ id });
    refs.add(ref);
    return ref;
  });
  const needed = new Set(nodes.flatMap((node) => node.needs));
  if (!refs.has(end) || nodes.length < 2 || nodes.some((node) => node.id !== end.id && !needed.has(node.id))) {
    throw new Error("The workflow must return a sign-off that depends on every other node");
  }
  return nodes;
};

const isTest = (test: Partial<Test> | null) =>
  typeof test?.name === "string" && test.name.trim() && ["passed", "failed", "skipped"].includes(test.status as string);

/** Runs a node's check. Without valid results from a command that succeeded, a failed test takes their place. */
const runCheck = async (job: JobContext, { id, check, secrets, container, checkContainer = container }: WorkflowNode, pull: PullRequest): Promise<Test[]> => {
  const { code, stdout } = await job.exec(check!, { name: `${id} check`, at: pull, secrets, container: checkContainer });
  const failed: Test = { name: code === null ? "Check timed out" : "Check command", status: "failed" };
  let tests: Test[];
  try {
    tests = JSON.parse(stdout);
  } catch {
    return [failed];
  }
  if (!Array.isArray(tests) || !tests.length || !tests.every(isTest)) return [failed];
  return [...tests.map(({ name, status }) => ({ name, status })), ...(code === 0 ? [] : [failed])];
};

export const report = (
  title: string, conclusion: string, nodes: { id: string }[], results: Record<string, { verdict: string; summary: string; tests?: Test[] }>,
  checks?: Pick<CheckResults, "failed" | "pending" | "passed">,
) => {
  const lines = [title, conclusion];
  for (const { id } of nodes) {
    const result = results[id];
    if (!result) continue;
    lines.push(`#### ${id} (${result.verdict})`, result.summary);
    if (result.tests?.length) lines.push(result.tests.map(({ name, status }) => `- ${status} — ${name}`).join("\n"));
  }
  if (checks) {
    const list = (status: "failed" | "pending" | "passed") => checks[status].map((name) => `- ${status} — ${name}`);
    lines.push("#### GitHub Actions", [...list("failed"), ...list("pending"), ...list("passed")].join("\n"));
  }
  return lines.join("\n\n");
};

/**
 * A workflow that takes an issue to a merged pull request. An agent builds it, and other agents review and test it.
 * Rejected work goes back to the builder, up to three times. The last agent's approval merges the exact commit that
 * it saw. Several jobs can build at the same time, and they are reviewed and merged one at a time.
 */
export const reviewedPullRequest = ({ workflow, ...options }: PullRequestOptions): Workflow =>
  runNodes(declareNodes(workflow), options);

export const runNodes = (nodes: WorkflowNode[], { requiredChecks = [], maxParallel = 1, followUp }: Omit<PullRequestOptions, "workflow">): Workflow => {
  if (requiredChecks.some((name) => !name.trim()) || new Set(requiredChecks).size !== requiredChecks.length) {
    throw new Error("requiredChecks needs distinct, nonempty check names");
  }
  if (!Number.isInteger(maxParallel) || maxParallel < 1 || maxParallel > 10) throw new Error("maxParallel must be an integer from 1 to 10");
  if (followUp && (!followUp.repo || !followUp.title?.trim() || !followUp.notes?.trim())) throw new Error("followUp needs a repo, a title and notes");
  const run: Workflow = async (job) => {
    const { outcome, pull, notes } = await job.lock("jobs", { limit: maxParallel }, () => ship(job, nodes, requiredChecks, followUp));
    // The job has released its locks, so a problem with the issue can't hold up other jobs.
    return followUp && notes ? `${outcome} ${await createFollowUp(job, followUp, pull, notes)}` : outcome;
  };
  return Object.assign(run, { nodes });
};

/** The nodes of a workflow that `runNodes` returned. */
export const nodesOf = (run: Workflow & { nodes?: WorkflowNode[] }) => run.nodes ?? [];

/** Finds a node that has no container of its own, and whose agent the job's `container` can't run. */
export const findMisplacedNode = (nodes: WorkflowNode[], container: ContainerContract) =>
  nodes.find((node) => !node.container && !hasRuntime(container, node.agent));

/** Creates the issue. The change is already merged, so an error doesn't stop the job. Then the notes go on the job's issue. */
const createFollowUp = async (job: JobContext, { repo, title }: FollowUp, pull: PullRequest, notes: string) => {
  try {
    const { url } = await job.createIssue({ repo, title: `${title} (${job.repo}#${pull.number})`, body: notes, pull });
    return `It created ${url}.`;
  } catch (error) {
    const failure = `Factory could not create the issue in ${repo}. ${error instanceof Error ? error.message : String(error)}`;
    // In a code block, GitHub doesn't act on what the agent wrote. A very long fence could end up in a second comment.
    const text = notes.replace(/`{20,}/g, "`".repeat(20));
    const fence = "`".repeat(Math.max(2, ...[...text.matchAll(/`+/g)].map(([run]) => run.length)) + 1);
    try {
      await job.comment(`These are the builder's notes for ${repo}, where Factory could not create an issue:\n\n${fence}markdown\n${text}\n${fence}`);
    } catch {
      return `${failure} It could not post the notes here either.`;
    }
    return failure;
  }
};

const ship = async (job: JobContext, nodes: WorkflowNode[], requiredChecks: string[], followUp?: FollowUp) => {
  const builder = nodes[0];
  const signOff = nodes.at(-1)!;
  let base = await job.base();
  let pull: PullRequest | undefined;
  let findings: string | undefined;
  let notes: string | undefined;
  let results: Record<string, Result> = {};
  let checks: CheckResults | undefined;
  let repairs = 0;
  let updates = 0;
  let missedReport = false;

  const build = async () => {
    // The last round's results are already on the pull request. If this build fails, they must not be posted again.
    results = {};
    checks = undefined;
    const change = await job.edit(builder.agent, {
      name: builder.id, at: pull ?? base, base, secrets: builder.secrets, container: builder.container, context: { task: TASK, findings, notes, results: {} },
      ...(followUp && { notes: notes ? `${followUp.notes}\n${KEEP_NOTES}` : followUp.notes }),
    });
    // A build that gave no answer keeps the earlier notes. An empty answer removes them.
    notes = change.notes ?? notes;
    pull = await job.publish(change);
    results = { [builder.id]: { verdict: "approved", summary: change.summary, commit: pull.head, ...(notes && { notes }) } };
    findings = undefined;
  };

  /** Posts the round's results on the pull request. A locked pull request must not stop the job. */
  const post = async (conclusion: string) => {
    if (!pull) return;
    try {
      await job.comment(report(`### Reviews of ${pull.head}`, conclusion, nodes, results, checks), { on: pull });
    } catch {
      missedReport = true;
    }
  };

  const update = async (latest: BaseCommit) => {
    if (latest.branch !== base.branch) throw new Error("The default branch changed.");
    // A busy default branch must not keep the other jobs waiting forever.
    if (++updates > MAX_UPDATES) throw new Error("The default branch kept moving after ten updates.");
    if (Object.keys(results).length > 1) await post(`The default branch moved to ${latest.sha}. The agents will review the updated pull request.`);
    base = latest;
    findings = "The base moved. Integrate the new base and resolve any conflicts.";
    await build();
  };

  /** Runs the nodes after the builder, each once the nodes that it needs approved. Resolves to the approvals, if all approved. */
  const review = async (current: PullRequest) => {
    const approvals: Review[] = [];
    const running = new Map<string, Promise<boolean>>([[builder.id, Promise.resolve(true)]]);
    const passCI = async () => {
      if (requiredChecks.length) checks = await job.checks(current, requiredChecks);
      return !checks?.failed.length && !checks?.pending.length;
    };
    for (const node of nodes.slice(1)) {
      running.set(node.id, (async () => {
        const needs = await Promise.all(node.needs.map((id) => running.get(id)!));
        if (needs.includes(false) || (node === signOff && !await passCI())) return false;
        const tests = node.check ? await runCheck(job, node, current) : undefined;
        const result = await job.review(node.agent, {
          name: node.id, at: current, secrets: node.secrets, container: node.container,
          context: {
            task: "Evaluate the commit against the issue. Request fixes for any unmet requirement.",
            results: { ...results }, tests, ...(node === signOff && { passedChecks: requiredChecks }),
          },
        });
        const failed = tests?.filter((test) => test.status !== "passed") ?? [];
        results[node.id] = {
          commit: result.commit, tests,
          verdict: failed.length ? "fix" : result.verdict,
          summary: failed.length ? `${failed.map(({ name, status }) => `${name} ${status}`).join(", ")}. ${result.summary}` : result.summary,
        };
        if (results[node.id].verdict !== "approved") return false;
        approvals.push(result);
        return true;
      })());
    }
    const approved = await Promise.all(running.values());
    return !approved.includes(false) && await passCI() ? approvals : undefined;
  };

  /** Reviews and repairs the pull request until it can merge. */
  const land = async () => {
    for (;;) {
      const latest = await job.base();
      if (latest.sha !== base.sha || latest.branch !== base.branch) {
        await update(latest);
        continue;
      }
      const current = pull!;
      const approvals = await review(current);
      if (approvals) {
        if (await job.merge(current, checks ? [...approvals, checks] : approvals)) return;
        continue;
      }
      const rejected = Object.entries(results).filter(([, { verdict }]) => verdict !== "approved");
      // Without a rejection, the checks didn't finish before the default branch moved.
      if (!rejected.length && !checks?.failed.length) continue;
      const reasons = rejected.map(([id, { summary }]) => `${id}: ${summary}`);
      if (!rejected.length) reasons.push(`GitHub Actions failed on ${current.head}. Fix ${checks!.failed.join(", ")}.`);
      if (++repairs > MAX_REPAIRS) throw new Error(`The repair limit was reached. ${reasons.join("\n")}`);
      await post("The builder will repair these findings.");
      findings = reasons.join("\n");
      await build();
    }
  };

  try {
    await build();
    // From here on, a merge by another job would make the reviews worthless.
    await job.lock("merge", land);
  } catch (error) {
    await post(error instanceof Error ? error.message : String(error));
    throw error;
  }
  const outcome = `It merged #${pull!.number} at ${pull!.head}.`;
  await post(outcome);
  return { outcome: missedReport ? `${outcome} Factory could not post every review on the pull request.` : outcome, pull: pull!, notes };
};

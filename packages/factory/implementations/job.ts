import * as v from "valibot";
import type { Selector } from "../contracts/channel.ts";
import type { WorkflowGenerator } from "@notation/durable/runtime";
import type { JobIssue, Workflow } from "../contracts/job.ts";
import type { JobEntry } from "../contracts/outpost.ts";
import { isRepoName } from "../lib/repos.ts";
import { parseTimeout, timeoutOption } from "../lib/timeout.ts";
import { declareNodes, findMisplacedNode, nodesOf, type PullRequestOptions, runNodes } from "../workflows/reviewed-pull-request.ts";
import type { Container } from "./container.ts";
import { OutpostGroup } from "./outpost.ts";

type BaseOptions = {
  event: Selector<unknown> & { jobActions: string[] };
  /** Runs the steps that don't name a container of their own. It needs the runtimes of their agents. */
  container: Container;
  /**
   * The events that pause the job. An event on an issue pauses the job of that issue, and any other event pauses this
   * job for all issues of the repo. Only the person who acted has to match the selector's `from`.
   */
  pause?: Selector<unknown> & { jobActions?: string[] };
  /** The events that resume the job. They don't resume what `factory jobs pause` paused. */
  resume?: Selector<unknown>;
};

export type JobOptions = BaseOptions & {
  /** Names of the outpost secrets that the workflow's steps can ask for. */
  secrets?: string[];
  /**
   * The repos, as `owner/name`, that the workflow can create issues in with `createIssue`. The `issueRepos` of the hub's
   * code host must allow them too.
   */
  issueRepos?: string[];
  /** What the job does. The hub calls it, and performs the steps that it asks for. */
  run: Workflow;
};

export type DurableJobOptions = BaseOptions & {
  /** Names of the outpost secrets that the workflow's steps can ask for. */
  secrets?: string[];
  /**
   * The repos, as `owner/name`, that the workflow can create issues in. The `issueRepos` of the hub's code host must
   * allow them too.
   */
  issueRepos?: string[];
  /**
   * How long the job may work, such as `"48h"`, and at least 1 minute. It defaults to 24 hours. Pauses and waits for an
   * account's usage limit don't count. At the limit, the hub stops the job.
   */
  timeout?: string;
  /** The events that stop the job, whatever its workflow does. */
  stop?: Selector<unknown> & { jobActions?: string[] };
  /** What the job does, as a workflow of `@notation/durable`. Its steps come from `@notation/factory/steps` and the code host's package. */
  durable: WorkflowGenerator<{ repo: string; issue: JobIssue }, any, any>;
};

/** @deprecated Pass `workflow` and `requiredChecks` to `reviewedPullRequest`, and its result to the job as `run`. */
export type NodeJobOptions = BaseOptions & Omit<PullRequestOptions, "maxParallel" | "followUp">;

/** Runs a workflow for each labelled GitHub issue. */
export class Job extends OutpostGroup {
  constructor(id: string, options: JobOptions);
  constructor(id: string, options: DurableJobOptions);
  /** @deprecated Pass `workflow` and `requiredChecks` to `reviewedPullRequest`, and its result to the job as `run`. */
  constructor(id: string, options: NodeJobOptions);
  constructor(id: string, options: JobOptions | NodeJobOptions | DurableJobOptions) {
    const { event, container } = options;
    const match = event.match as { labels?: string[]; from?: unknown; actions?: string[] };
    if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(id) || Object.hasOwn(Object.prototype, id)) throw new Error(`Invalid job name ${id}`);
    if (event.event !== "issues" || !match?.labels?.length || match.labels.some((label) => !label.trim()) ||
        !match.from || (Array.isArray(match.from) && !match.from.length)) {
      throw new Error(`Job ${id} needs an issue selector with labels and from`);
    }
    if (!event.jobActions.length || event.jobActions.some((action) => !["opened", "labeled"].includes(action))) {
      throw new Error(`Job ${id} supports only opened and labeled issue events`);
    }
    if (!container.runtimes.length) throw new Error(`Job ${id} needs a container with a runtime`);
    let run: Workflow | undefined;
    const durable = "durable" in options ? options.durable : undefined;
    const stop = "durable" in options ? options.stop : undefined;
    const timeout = "durable" in options && options.timeout !== undefined ? v.parse(timeoutOption("timeout"), options.timeout) : undefined;
    let secrets: string[];
    let issueRepos: string[] = [];
    let old: Pick<JobEntry, "nodes" | "requiredChecks"> | undefined;
    if ("durable" in options) {
      ({ secrets = [], issueRepos = [] } = options);
      if (typeof durable !== "function") throw new Error(`Job ${id} needs a workflow of @notation/durable`);
    } else if ("workflow" in options) {
      const nodes = declareNodes(options.workflow);
      run = runNodes(nodes, { requiredChecks: options.requiredChecks });
      secrets = [...new Set(nodes.flatMap((node) => node.secrets ?? []))];
      old = {
        nodes: nodes.map(({ id, agent, needs, secrets = [], check }) => ({ id, agent: agent.id, needs, secrets, ...(check && { check }) })),
        requiredChecks: options.requiredChecks ?? [],
      };
    } else {
      ({ run, secrets = [], issueRepos = [] } = options);
      if (typeof run !== "function") throw new Error(`Job ${id} needs a run function`);
    }
    const nodes = run ? nodesOf(run) : [];
    // The hub also evaluates outposts that an earlier version deployed. An error here would stop all of their jobs, so a
    // `run` whose nodes name no containers still only fails when it reaches the node.
    const checked = "workflow" in options || nodes.some((node) => node.container || node.checkContainer);
    const misplaced = checked && findMisplacedNode(nodes, container);
    if (misplaced) throw new Error(`Job ${id} needs runtime ${misplaced.agent.runtime.id} in container ${container.id} for node ${misplaced.id}`);
    if (secrets.some((secret) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(secret))) throw new Error(`Job ${id} has an invalid secret name`);
    const invalid = issueRepos.find((repo) => !isRepoName(repo));
    if (invalid !== undefined) throw new Error(`Job ${id} needs issueRepos as owner/name, and not ${invalid}`);
    const { pause, resume } = options;
    // The default of an issue selector is `opened`, which can't be meant for an issue that is paused.
    if (resume?.event === "issues" && String((resume.match as { actions?: string[] }).actions) === "opened") {
      throw new Error(`Job ${id} needs an issue selector with actions for resume, such as unlabeled`);
    }
    super("factory/Job", id, { run, durable });
    this.outpost.store.contribute({
      jobs: {
        [id]: {
          channel: event.channel.id,
          event: event.event,
          match: { ...match, labels: match.labels, from: match.from, actions: event.jobActions },
          container: container.id,
          secrets,
          ...(timeout && { timeoutMs: parseTimeout(timeout) }),
          ...(issueRepos.length && { issueRepos }),
          ...(pause && {
            pause: {
              channel: pause.channel.id, event: pause.event,
              match: pause.jobActions ? { ...pause.match as object, actions: pause.jobActions } : pause.match,
            },
          }),
          ...(durable && { durable: true }),
          ...(stop && {
            stop: {
              channel: stop.channel.id, event: stop.event,
              match: stop.jobActions ? { ...stop.match as object, actions: stop.jobActions } : stop.match,
            },
          }),
          ...(resume && { resume: { channel: resume.channel.id, event: resume.event, match: resume.match } }),
          ...old,
        },
      },
    });
  }
}

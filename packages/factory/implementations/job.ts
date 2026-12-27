import type { Selector } from "../contracts/channel.ts";
import { type Agent, type JobNode, MAX_PARALLEL_JOBS } from "../contracts/outpost.ts";
import type { Container } from "./container.ts";
import { OutpostGroup } from "./outpost.ts";

type NodeRef = { readonly id: string };
type NodeOptions = {
  agent: Agent;
  /** Names of OutpostSecrets required by this node. */
  secrets?: string[];
  /** Runs in a clean checkout and prints a JSON array of test names and statuses. */
  check?: string;
};
type DeclareNode = {
  (id: string, options: NodeOptions): NodeRef;
  (id: string, dependencies: NodeRef[], options: NodeOptions): NodeRef;
};

export type JobOptions = {
  event: Selector<unknown> & { jobActions: string[] };
  container: Container;
  /** GitHub Actions checks that must succeed on the candidate before sign-off. */
  requiredChecks?: string[];
  /** How many issues can be in progress at the same time, from 1 to 10. They build in parallel, but are reviewed and merged one at a time. Defaults to 1. */
  maxParallel?: number;
  /** Returns the agent that signs off the work. The root agent implements it and fixes findings. */
  workflow: (node: DeclareNode) => NodeRef;
};

const validId = (name: string) => /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(name) && !Object.hasOwn(Object.prototype, name);

/** Runs a graph of agents for a labelled GitHub issue. */
export class Job extends OutpostGroup {
  constructor(id: string, { event, container, workflow, requiredChecks = [], maxParallel = 1 }: JobOptions) {
    const match = event.match as { labels?: string[]; from?: unknown; actions?: string[] };
    if (!validId(id)) throw new Error(`Invalid job name ${id}`);
    if (event.event !== "issues" || !match?.labels?.length || match.labels.some((label) => !label.trim()) ||
        !match.from || (Array.isArray(match.from) && !match.from.length)) {
      throw new Error(`Job ${id} needs an issue selector with labels and from`);
    }
    if (!event.jobActions.length || event.jobActions.some((action) => !["opened", "labeled"].includes(action))) {
      throw new Error(`Job ${id} supports only opened and labeled issue events`);
    }
    if (requiredChecks.some((name) => !name.trim()) || new Set(requiredChecks).size !== requiredChecks.length) {
      throw new Error(`Job ${id} needs distinct, nonempty check names`);
    }
    if (!Number.isInteger(maxParallel) || maxParallel < 1 || maxParallel > MAX_PARALLEL_JOBS) {
      throw new Error(`Job ${id} needs a maxParallel from 1 to ${MAX_PARALLEL_JOBS}`);
    }
    const nodes: JobNode[] = [];
    const refs = new Set<NodeRef>();
    const declare = (name: string, input: NodeOptions | NodeRef[], options?: NodeOptions) => {
      const dependencies = Array.isArray(input) ? input : [];
      const { agent, secrets = [], check } = Array.isArray(input) ? options! : input;
      if (!validId(name) || nodes.some((node) => node.id === name)) throw new Error(`Invalid or repeated node ${name}`);
      if (dependencies.some((ref) => !refs.has(ref)) || new Set(dependencies).size !== dependencies.length) {
        throw new Error(`Node ${name} must depend on distinct earlier nodes of job ${id}`);
      }
      if (nodes.length && !dependencies.length) throw new Error(`Job ${id} needs a single root`);
      if (!container.runtimes.some((runtime) => runtime.id === agent.runtime.id)) {
        throw new Error(`Job ${id} needs runtime ${agent.runtime.id} in container ${container.id}`);
      }
      if (secrets.some((secret) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(secret))) throw new Error(`Invalid secret on node ${name}`);
      if (check !== undefined && (!check.trim() || !dependencies.length)) throw new Error(`Invalid check on node ${name}`);
      nodes.push({ id: name, agent: agent.id, needs: dependencies.map((ref) => ref.id), secrets, ...(check && { check }) });
      const ref = Object.freeze({ id: name });
      refs.add(ref);
      return ref;
    };
    const end = workflow(declare);
    const needed = new Set(nodes.flatMap((node) => node.needs));
    if (!refs.has(end) || nodes.length < 2 || nodes.some((node) => node.id !== end.id && !needed.has(node.id))) {
      throw new Error(`Job ${id} must return a sign-off that depends on every other node`);
    }
    super("factory/Job", id, {});
    this.outpost.store.contribute({
      jobs: {
        [id]: {
          channel: event.channel.id,
          event: event.event,
          match: { ...match, actions: event.jobActions },
          container: container.id,
          nodes,
          requiredChecks,
          ...(maxParallel > 1 && { maxParallel }),
        },
      },
    });
  }
}

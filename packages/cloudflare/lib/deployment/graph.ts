import type { NodeDurableRuntime } from "@notation/core";
import type { Identity } from "./ownership.ts";
import type { Target } from "./protocol.ts";

export const provider = "@notation/factory-cloudflare";
export const types = { artifact: "factory/outposts/Artifact", outpost: "factory/outposts/Worker", build: "factory/outposts/Build" } as const;
export type Unit = Identity & { owner: string; creating?: string };

// A child carries its parents' IDs. Those copies can't replace missing parent records during destroy.
export const readGraph = async (runtime: NodeDurableRuntime, target: Target, repo: string) => {
  const graph = new Map<string, Unit>();
  const records = await runtime.state.values();
  const ids = new Set(records.map(({ id }) => id));
  for (const record of records) {
    const { params, output, id } = record;
    const { Worker: worker, Container: container, Owner: owner } = params;
    const kind = Object.entries(types).find(([, type]) => type === record.type)?.[0];
    if (record.provider !== provider || params.AccountId !== target.accountId || params.Namespace !== target.namespace ||
      params.Repo !== repo.toLowerCase() || typeof worker !== "string" || typeof container !== "string" ||
      typeof owner !== "string" || !/^factory-[0-9a-f]{32}$/.test(owner) || !kind || id !== `${kind}:${worker}` ||
      record.kind || record.retired?.length) throw new Error(`Unexpected outpost state at ${id}.`);
    const parents = kind === "artifact" ? [] : [`artifact:${worker}`];
    if (kind === "build") parents.push(`outpost:${worker}`);
    if (parents.length !== record.dependsOn?.length || parents.some((parent) => !ids.has(parent) || !record.dependsOn?.includes(parent))) {
      throw new Error(`Incomplete outpost graph at ${id}. Restore the outpost store.`);
    }
    const unit: Unit = graph.get(worker) ?? { worker, container, owner };
    if (unit.container !== container || unit.owner !== owner) throw new Error(`Conflicting outpost identity at ${id}.`);
    if (record.lastOperation === "creating") unit.creating = kind;
    for (const [field, value] of Object.entries({ ...params, ...output })) {
      if (field in params && field in output && params[field] !== output[field]) throw new Error(`Conflicting ${field} at ${id}.`);
      const name = fields[field];
      if (!name || value === undefined) continue;
      if (typeof value !== "string" || !value || (unit[name] && unit[name] !== value)) throw new Error(`Conflicting identity at ${id}.`);
      unit[name] = value;
    }
    graph.set(worker, unit);
  }
  return graph;
};

const fields: Record<string, keyof Identity> = {
  RepoId: "repoId", Tag: "tag", Trigger: "trigger", ApplicationId: "appId", NamespaceId: "namespaceId",
};

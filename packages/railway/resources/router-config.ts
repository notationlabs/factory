import { mergeContributions, resource, ResourceNotFoundError } from "@notation/resource";
import { type RouterConfig as Config, single } from "@notation/factory";
import * as v from "valibot";
import {
  deleteSharedVariable,
  findSharedVariable,
  putSharedVariable,
  type SharedVariableKey,
} from "../lib/railway.ts";
import type { ProjectInstance } from "./project.ts";

type Settings = Partial<Pick<Config, "connections" | "codeHost" | "operators">>;

type RouterConfigApi = {
  Key: SharedVariableKey;
  CreateParams: SharedVariableKey & Settings;
  UpdateParams: Settings;
  ReadResult: {};
};

const connectionEntry = v.object({
  provider: v.string(),
  source: v.string(),
  credentials: v.record(v.string(), v.string()),
  channel: v.optional(v.string()),
});

const codeHostEntry = v.object({
  provider: v.string(),
  connection: v.string(),
  allow: v.array(
    v.object({ owner: v.string(), repo: v.optional(v.string()) }),
  ),
});

const operatorsEntry = v.looseObject({ provider: v.string() });

const routerConfig = resource<RouterConfigApi>({
  type: "railway/router/RouterConfig",
  provider: "@notation/factory-railway",
  deletes: false,
});

const routerConfigSchema = routerConfig.defineSchema({
  projectId: {
    propertyType: "param",
    presence: "required",
    immutable: true,
    secondaryKey: true,
    value: v.string(),
  },
  environmentId: {
    propertyType: "param",
    presence: "required",
    immutable: true,
    secondaryKey: true,
    value: v.string(),
  },
  name: {
    propertyType: "param",
    presence: "required",
    immutable: true,
    primaryKey: true,
    value: v.pipe(v.string(), v.nonEmpty()),
  },
  connections: {
    propertyType: "param",
    presence: "optional",
    value: v.record(v.string(), connectionEntry),
    collect: mergeContributions,
  },
  codeHost: {
    propertyType: "param",
    presence: "optional",
    value: codeHostEntry,
    collect: single,
  },
  operators: {
    propertyType: "param",
    presence: "optional",
    value: operatorsEntry,
    collect: single,
  },
} as const);

/**
 * The router's config, as JSON in a shared variable that the router's service
 * references. It holds no secrets. It is its own resource for the same reason
 * as Cloudflare's: see its RouterConfig.
 */
export const RouterConfig = routerConfigSchema
  .defineOperations({
    create: async ({ projectId, environmentId, name, ...config }) =>
      putSharedVariable({ projectId, environmentId, name }, JSON.stringify(config)),
    read: async (key) => {
      if (!(await findSharedVariable(key))) {
        throw new ResourceNotFoundError(`The environment has no shared variable ${key.name}.`);
      }
      return {};
    },
    update: async (key, _patch, { projectId: _p, environmentId: _e, name: _n, ...config }) =>
      putSharedVariable(key, JSON.stringify(config)),
    delete: async (key) => deleteSharedVariable(key),
  })
  .requireDependencies<{ project: ProjectInstance }>()
  .deriveParams(({ deps }) => ({
    projectId: deps.project.output.id,
    environmentId: deps.project.output.environmentId,
  }));

export type RouterConfigInstance = InstanceType<typeof RouterConfig>;

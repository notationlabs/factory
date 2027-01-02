import * as v from "valibot";
import type { PolicyContract, Runtime } from "../contracts/outpost.ts";
import { timeoutOption } from "../lib/timeout.ts";
import { OutpostGroup } from "./outpost.ts";

const containerConfig = v.object({
  /**
   * The container's Dockerfile, relative to `.factory/`, which builds with
   * `.factory/` as its context. Without it, the container gets Factory's
   * default image, which has Claude Code and Droid.
   */
  image: v.optional(v.string()),
  /**
   * The size of the machine: one of the provider's names, such as
   * Cloudflare's `standard-2`, or its resources, such as
   * `{ vcpu: 2, memoryMib: 10240, diskMb: 16000 }`. Without it, the
   * provider picks its default.
   */
  instanceType: v.optional(
    v.union([
      v.string(),
      v.strictObject({ vcpu: v.number(), memoryMib: v.number(), diskMb: v.number() }),
    ]),
  ),
  /**
   * The longest that an agent may take in one run, such as `"45m"` or
   * `"48h"`, and at least 1 minute. At the limit, Factory stops the agent
   * and saves its work.
   */
  runTimeout: v.optional(timeoutOption("runTimeout"), "2h"),
  /**
   * The longest that an agent, or a command of a job, may go without any
   * output, such as `"30m"`, and at least 1 minute. At the limit, Factory
   * stops the agent or the command, and saves an agent's work. An agent has
   * no output while it waits for a command, so this must be longer than the
   * longest command that the agent runs.
   */
  idleTimeout: v.optional(timeoutOption("idleTimeout"), "2h"),
  runtimes: v.optional(
    v.array(
      v.custom<Runtime>(
        (runtime) =>
          typeof runtime === "object" &&
          runtime !== null &&
          typeof (runtime as { id?: unknown }).id === "string",
        "A runtime is an object with an id.",
      ),
    ),
    [],
  ),
  /** `~/…` paths written to `/data/home` at startup: a string is a file in `.factory/`, an object is written as JSON. */
  files: v.optional(
    v.record(
      v.string(),
      v.union([v.string(), v.record(v.string(), v.unknown())]),
    ),
    {},
  ),
});
export type ContainerConfig = v.InferInput<typeof containerConfig>;

export type ContainerOptions = ContainerConfig & {
  policies?: PolicyContract[];
};

/** A repo's machine: its image, the runtimes its image installs, and the policies it may mint credentials for. */
export class Container extends OutpostGroup<ContainerConfig> {
  readonly runtimes: Runtime[];
  readonly policies: PolicyContract[];

  constructor(id: string, { policies = [], ...config }: ContainerOptions) {
    const { image, instanceType, runTimeout, idleTimeout, runtimes, files } = v.parse(containerConfig, config);
    const seen = new Set<string>();
    for (const runtime of runtimes) {
      if (seen.has(runtime.id)) {
        throw new Error(`container ${id} lists runtime ${runtime.id} twice`);
      }
      seen.add(runtime.id);
    }
    super("factory/Container", id, config);
    this.runtimes = runtimes;
    this.policies = policies;
    this.outpost.store.contribute({
      containers: {
        [id]: {
          ...(image && { image }),
          ...(instanceType && { instanceType }),
          runTimeoutMs: runTimeout,
          idleTimeoutMs: idleTimeout,
          runtimes: runtimes.map((r) => r.id),
          policies: policies.map((p) => p.id),
          files,
        },
      },
    });
  }
}

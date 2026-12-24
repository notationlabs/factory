import { type Agent as AgentContract, commitTrailerSchema, OutpostGroup } from "@notation/factory";
import * as v from "valibot";
import { runtime } from "./runtime.ts";

const agentConfig = v.object({
  model: v.optional(v.string()),
  effort: v.optional(v.picklist(["minimal", "low", "medium", "high", "xhigh"])),
  systemPrompt: v.optional(v.string()),
  /** Ends each commit that the agent makes, such as `Co-authored-by: Acme Bot <bot@acme.com>`. Without it, commits get no trailer. */
  commitTrailer: v.optional(commitTrailerSchema),
  files: v.optional(v.record(v.string(), v.string())),
});
export type AgentConfig = v.InferInput<typeof agentConfig>;

export type AgentOptions = AgentConfig;

export class Agent extends OutpostGroup<AgentConfig> implements AgentContract {
  readonly runtime = runtime;

  constructor(id: string, config: AgentOptions) {
    const settings = v.parse(agentConfig, config);
    super("codex/Agent", id, config);
    this.outpost.store.contribute({
      agents: { [id]: { runtime: runtime.id, ...settings } },
    });
  }
}

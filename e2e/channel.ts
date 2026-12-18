import type { ChannelModule, SourceChange } from "@notation/factory/router";
import { COMMITS, type Commit, REPO } from "./commits.ts";

/** Serves the repo's commits, and takes webhooks that the test sends. It reads no real repo, and writes no checks. */
export const channel: ChannelModule["channel"] = (ctx) => ({
  receive: async (request) => {
    if (request.headers.get("x-webhook-key") !== (await ctx.secret("WEBHOOK_KEY"))) return { status: "rejected", reason: "wrong key" };
    return { status: "source", changes: [(await request.json()) as SourceChange] };
  },
  match: () => undefined,
  sync: async () => {},
  repos: async () => [REPO],
  read: async (_repo, _dir, ref = "first") => ({ ref, files: COMMITS[ref as Commit] }),
  writeStatus: async () => {},
  writeCheck: async () => {},
});

import { readFileSync } from "node:fs";
import type { Runtime } from "@notation/factory";

export const runtime: Runtime = {
  id: "codex",
  get setup() {
    return readFileSync(new URL("../runtime/setup.sh", import.meta.url), "utf8");
  },
  get runner() {
    return readFileSync(new URL("../runtime/runner.ts", import.meta.url), "utf8");
  },
};

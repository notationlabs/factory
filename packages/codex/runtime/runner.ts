import { glob, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentEntry, RuntimeRunner } from "@notation/factory";

type Event = {
  type: string;
  thread_id?: string;
  item?: { type: string; text?: string; phase?: string; command?: string; tool?: string; arguments?: unknown };
  error?: { message?: string };
};

const readEvent = (line: string): Event | undefined => {
  if (!line.startsWith("{")) return;
  try {
    return JSON.parse(line);
  } catch {
    return;
  }
};

const message = (event?: Event) =>
  event?.type === "item.completed" && event.item?.type === "agent_message" ? event.item.text : undefined;

const options = async (agent: AgentEntry, configDir: string) => {
  // Keep JSON parse errors out of the thread. They can include part of a token.
  const signedIn = await readFile(join(configDir, "auth.json"), "utf8")
    .then((text) => JSON.parse(text)?.auth_mode === "chatgpt")
    .catch(() => false);
  if (!signedIn) {
    throw new Error(`Sign in over Factory SSH with CODEX_HOME=${configDir} codex login --device-auth, then retry.`);
  }
  const args = ["-c", 'forced_login_method="chatgpt"'];
  if (typeof agent.model === "string") args.push("--model", agent.model);
  if (typeof agent.effort === "string") args.push("-c", `model_reasoning_effort="${agent.effort}"`);
  return args;
};

const codex: RuntimeRunner = {
  command: "codex",
  name: "Codex",
  configDir: ".codex",
  configEnv: (dir) => ({ CODEX_HOME: dir }),
  transcripts: "sessions",
  transcriptPaths: async (dir, id) => {
    const paths: string[] = [];
    for await (const path of glob("????/??/??/rollout-*.jsonl", { cwd: dir })) {
      if (path.endsWith(`-${id}.jsonl`)) paths.push(path);
    }
    return paths;
  },
  args: async ({ agent }, { configDir }) => [
    "exec", "--json", "--sandbox", "workspace-write", ...(await options(agent, configDir)),
  ],
  interactive: async (id, agent, { configDir }) => ({
    argv: ["codex", "resume", id, ...(await options(agent, configDir))],
  }),
  message: (line) => {
    const event = readEvent(line);
    return event?.item?.phase === "commentary" ? message(event) : undefined;
  },
  input: ({ prompt, systemPrompt }) => `${systemPrompt}\n\n${prompt}`,
  resume: (id) => ["resume", id],
  session: (line) => {
    const event = readEvent(line);
    return event?.type === "thread.started" ? event.thread_id : undefined;
  },
  tools: (line) => {
    const event = readEvent(line);
    if (event?.type !== "item.started") return [];
    const item = event.item;
    if (item?.type === "command_execution") return [{ name: "shell", input: { command: item.command } }];
    if (item?.type === "mcp_tool_call" && item.tool) return [{ name: item.tool, input: item.arguments }];
    return [];
  },
  parse: (stdout) => {
    let sessionId: string | undefined;
    let result: string | undefined;
    for (const line of stdout.split("\n")) {
      const event = readEvent(line);
      if (!event) continue;
      if (event.type === "thread.started") sessionId = event.thread_id;
      if (event.type === "turn.failed") return { sessionId, isError: true, result: event.error?.message };
      if (event.type === "turn.completed") return { sessionId, result };
      if (event.item?.phase !== "commentary") result = message(event) ?? result;
    }
    return undefined;
  },
};

export default codex;

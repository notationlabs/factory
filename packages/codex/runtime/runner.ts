import { glob, open } from "node:fs/promises";
import { join } from "node:path";
import type { AgentEntry, RuntimeRunner } from "@notation/factory";

type Event = {
  type: string;
  thread_id?: string;
  timestamp?: string;
  payload?: { model?: string; effort?: string };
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

const options = (agent: AgentEntry) => {
  // The container isolates the CLI. Git also needs the bare clone outside the worktree.
  const args = ["--dangerously-bypass-approvals-and-sandbox", "-c", 'forced_login_method="chatgpt"', "-c", 'cli_auth_credentials_store="file"'];
  if (typeof agent.model === "string") args.push("--model", agent.model);
  if (typeof agent.effort === "string") args.push("-c", `model_reasoning_effort="${agent.effort}"`);
  return args;
};

const transcriptPaths = async (dir: string, id: string) => {
  const paths: string[] = [];
  for await (const path of glob("????/??/??/rollout-*.jsonl", { cwd: dir })) {
    if (path.endsWith(`-${id}.jsonl`)) paths.push(path);
  }
  return paths;
};

const codex: RuntimeRunner = {
  command: "codex",
  name: "Codex",
  configDir: ".codex",
  configEnv: (dir) => ({ CODEX_HOME: dir }),
  credential: {
    env: "CODEX_AUTH_JSON",
    file: "auth.json",
    valid(value) {
      try {
        const auth = JSON.parse(value);
        return auth?.auth_mode === "chatgpt" && ["access_token", "refresh_token"].every(
          (key) => typeof auth.tokens?.[key] === "string" && auth.tokens[key].length > 0,
        );
      } catch {
        // JSON parse errors can include part of a token.
        return false;
      }
    },
  },
  transcripts: "sessions",
  transcriptPaths,
  transcriptSettings: async (dir, id, startedAt) => {
    let settings: { model: string; effort?: string } | undefined;
    let latest = startedAt;
    for (const path of await transcriptPaths(dir, id)) {
      const file = await open(join(dir, path));
      try {
        for await (const line of file.readLines()) {
          if (!line.includes('"turn_context"')) continue;
          const event = readEvent(line);
          if (event?.type !== "turn_context" || !event.timestamp) continue;
          // Resumed sessions include earlier turns, even when this run failed before choosing a model.
          const time = Date.parse(event.timestamp);
          if (!Number.isFinite(time) || time < latest) continue;
          const { model, effort } = event.payload ?? {};
          if (typeof model !== "string" || !model) continue;
          latest = time;
          settings = { model, ...(typeof effort === "string" && { effort }) };
        }
      } finally {
        await file.close();
      }
    }
    return settings;
  },
  args: async ({ agent }) => ["exec", "--json", ...options(agent)],
  interactive: (id, agent) => ({
    argv: ["codex", "resume", id, ...options(agent)],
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

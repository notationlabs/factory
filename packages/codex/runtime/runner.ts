import { glob, open } from "node:fs/promises";
import { join } from "node:path";
import type { AgentEntry, CompactCall, RuntimeRunner } from "@notation/factory";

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

// exec --json (0.180.0) gives only the local time for a reset today.
// A later date includes the ordinal day and year.
const usageLimit = (message?: string) => {
  if (!message?.startsWith("You’ve hit your usage limit.")) return;
  const reset = /[Tt]ry again at (?:(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{1,2})(?:st|nd|rd|th), (\d{4}) )?(1[0-2]|[1-9]):([0-5]\d) (AM|PM)\.$/.exec(message);
  if (!reset) return {};
  const [, month, day, year, hour, minute, period] = reset;
  const date = new Date();
  if (month) date.setFullYear(Number(year), "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ").indexOf(month), Number(day));
  date.setHours(Number(hour) % 12 + (period === "PM" ? 12 : 0), Number(minute), 0, 0);
  return { resetsAt: date.getTime() };
};

/** A message of the app-server's JSON-RPC protocol. */
type ServerMessage = {
  id?: number;
  method?: string;
  result?: unknown;
  error?: { message?: string };
  params?: {
    item?: { type?: string };
    turn?: { status?: string; error?: { message?: string } | null };
    error?: { message?: string };
    tokenUsage?: { last?: { totalTokens?: number }; modelContextWindow?: number | null };
  };
};

const readServerMessage = (line: string): ServerMessage | undefined => {
  if (!line.startsWith("{")) return;
  try {
    return JSON.parse(line);
  } catch {
    return;
  }
};

const request = (message: object) => `${JSON.stringify(message)}\n`;

/**
 * Compacts a thread over `codex app-server`, since `codex exec` can't. The
 * server replays the thread's token usage when it resumes the thread, and
 * sends an estimate of the new usage just before the compaction completes.
 * See https://learn.chatgpt.com/docs/app-server.md.
 */
const compactCall = (threadId: string, focus?: string): CompactCall => ({
  args: ["app-server", ...LOGIN],
  input: request({ id: 1, method: "initialize", params: { clientInfo: { name: "notation-factory", title: "Notation Factory", version: "1" } } }),
  respond: (line) => {
    const event = readServerMessage(line);
    if (event?.method === "turn/completed" || (event?.id !== undefined && event.error)) return null;
    if (event?.id === 1 && event.result) {
      return request({ method: "initialized" }) + request({ id: 2, method: "thread/resume", params: { threadId } });
    }
    if (event?.id === 2 && event.result) return request({ id: 3, method: "thread/compact/start", params: { threadId } });
    return undefined;
  },
  parse: (stdout) => {
    let before: number | undefined;
    let used: number | undefined;
    let window: number | undefined;
    let compacted = false;
    let error: string | undefined;
    for (const line of stdout.split("\n")) {
      const event = readServerMessage(line);
      if (!event) continue;
      if (event.id !== undefined && event.error) return { sessionId: threadId, isError: true, result: event.error.message };
      const { item, turn, tokenUsage } = event.params ?? {};
      if (event.method === "error") error = event.params?.error?.message;
      if (event.method === "thread/tokenUsage/updated") {
        used = tokenUsage?.last?.totalTokens;
        window = tokenUsage?.modelContextWindow ?? undefined;
      }
      if (event.method === "item/started" && item?.type === "contextCompaction") {
        before = used;
        used = undefined;
      }
      if (event.method === "item/completed" && item?.type === "contextCompaction") compacted = true;
      if (event.method !== "turn/completed") continue;
      if (!compacted || turn?.status !== "completed") {
        return { sessionId: threadId, isError: true, result: turn?.error?.message ?? error ?? "Codex didn't compact the thread." };
      }
      return {
        sessionId: threadId,
        stats: { ...(used !== undefined && { contextUsed: used }), ...(window !== undefined && { contextWindow: window }) },
        compaction: {
          ...(before !== undefined && { before }),
          ...(used !== undefined && { after: used }),
          ...(focus && { note: "Codex takes no instructions for compacting, so it ignored yours." }),
        },
      };
    }
    return undefined;
  },
});

const message = (event?: Event) =>
  event?.type === "item.completed" && event.item?.type === "agent_message" ? event.item.text : undefined;

/** Has the CLI use the login that the runner writes to its config directory. */
const LOGIN = ["-c", 'forced_login_method="chatgpt"', "-c", 'cli_auth_credentials_store="file"'];

const options = (agent: AgentEntry) => {
  // The container isolates the CLI. Git also needs the bare clone outside the worktree.
  // A login shell resets PATH, which drops the runner's `gh` and `git` wrappers and the image's own PATH.
  const args = ["--dangerously-bypass-approvals-and-sandbox", "-c", "allow_login_shell=false", ...LOGIN];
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
  // ChatGPT's workspace settings decide whether Codex adds it, and Codex has no setting to turn it off.
  // See https://github.com/openai/codex/tree/rust-v0.180.0/codex-rs/ext/git-attribution.
  commitTrailer: "Co-authored-by: Codex <noreply@openai.com>",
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
  compact: async (_run, _context, id, focus) => compactCall(id, focus),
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
      if (event.type === "turn.failed") {
        const result = event.error?.message;
        const limit = usageLimit(result);
        return { sessionId, isError: true, result, ...(limit && { usageLimit: limit }) };
      }
      if (event.type === "turn.completed") return { sessionId, result };
      if (event.item?.phase !== "commentary") result = message(event) ?? result;
    }
    return undefined;
  },
};

export default codex;

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgentEntry, CompactCall, RuntimeRunner } from "@notation/factory";

/** One line of Droid's stream-json output. */
type StreamEvent = {
  type?: string;
  subtype?: string;
  model?: string;
  role?: string;
  text?: string;
  finalText?: string;
  message?: string;
  session_id?: string;
  numTurns?: number;
  num_turns?: number;
  toolName?: string;
  parameters?: unknown;
};

const parseLine = (line: string): StreamEvent | undefined => {
  if (!line.startsWith("{")) return undefined;
  try {
    return JSON.parse(line) as StreamEvent;
  } catch {
    return undefined;
  }
};

/**
 * Sets Droid's user setting `showThinkingInMainView`. Without it, Droid asks
 * Claude models for thinking as progress updates, and writes them as
 * assistant messages that the output can't tell apart from the agent's
 * text. With it, all thinking comes as reasoning events. Droid reads the
 * setting only from the user's settings, not from `--settings`, and only when
 * it creates a session.
 */
const hideThinking = async (configDir: string) => {
  const path = join(configDir, "settings.json");
  let current: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) current = parsed as Record<string, unknown>;
  } catch {
    // Droid creates the file itself when it has never run.
  }
  if (current.showThinkingInMainView === true) return;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify({ ...current, showThinkingInMainView: true }, null, 2)}\n`);
};

/**
 * Writes the agent's settings to a file for `--settings`, which Droid merges
 * for that process only, and resolves to its path. Turns off Droid's own
 * commit trailer unless the agent's settings set it.
 */
const settingsFile = async (agent: { id: string } & AgentEntry, dataDir: string) => {
  const path = join(dataDir, "agents", agent.id, "settings.json");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify({ includeCoAuthoredByDroid: false, ...(agent.settings as object | undefined) }, null, 2)}\n`);
  return path;
};

/** A message of Droid's JSON-RPC mode. */
type RpcMessage = {
  type?: string;
  id?: string | null;
  result?: { newSessionId?: string; used?: number; limit?: number };
  error?: { message?: string };
};

const readResponse = (line: string): RpcMessage | undefined => {
  const message = parseLine(line) as RpcMessage | undefined;
  return message?.type === "response" ? message : undefined;
};

/**
 * Compacts a session over `droid exec`'s JSON-RPC mode, since its other
 * modes can't. Asks for the context's size before and after, which Droid
 * estimates. The session keeps the model that it last ran with.
 * See https://docs.factory.com/droid-exec/stream-jsonrpc-reference.md.
 */
const compactCall = (sessionId: string, settings: string, focus?: string): CompactCall => {
  const requests: [method: string, params: object][] = [
    ["droid.load_session", { sessionId }],
    ["droid.get_context_stats", {}],
    ["droid.compact_session", focus ? { customInstructions: focus } : {}],
    ["droid.get_context_stats", {}],
  ];
  // A request's ID is its place in the list, from 1.
  const request = (id: number) => {
    const [method, params] = requests[id - 1]!;
    return `${JSON.stringify({ jsonrpc: "2.0", factoryApiVersion: "1.0.0", type: "request", id: String(id), method, params })}\n`;
  };
  return {
    args: ["exec", "--input-format", "stream-jsonrpc", "--output-format", "stream-jsonrpc", "--settings", settings],
    input: request(1),
    respond: (line) => {
      const response = readResponse(line);
      if (!response) return undefined;
      const next = Number(response.id) + 1;
      return response.error || next > requests.length ? null : request(next);
    },
    parse: (stdout) => {
      const results: Record<string, RpcMessage["result"]> = {};
      for (const line of stdout.split("\n")) {
        const response = readResponse(line);
        if (!response) continue;
        if (response.error) return { sessionId, isError: true, result: response.error.message };
        results[String(response.id)] = response.result;
      }
      const after = results[requests.length];
      if (!after) return undefined;
      return {
        sessionId: results[3]?.newSessionId ?? sessionId,
        stats: { ...(after.used !== undefined && { contextUsed: after.used }), ...(after.limit !== undefined && { contextWindow: after.limit }) },
        compaction: { ...(results[2]?.used !== undefined && { before: results[2].used }), ...(after.used !== undefined && { after: after.used }) },
      };
    },
  };
};

/** How the runner runs Droid. Containers import it with no packages, so it imports only Node's. */
const droid: RuntimeRunner = {
  command: "droid",
  name: "Droid",
  configDir: ".factory",
  // Droid has no variable for its config directory, but reads it from
  // `.factory` under FACTORY_HOME_OVERRIDE in place of the home.
  configEnv: (dir) => ({ FACTORY_HOME_OVERRIDE: dirname(dir) }),
  transcripts: "sessions",
  args: async (run, { systemPrompt, dataDir, configDir }) => {
    const { agent } = run;
    await hideThinking(configDir);
    // exec reads the prompt from stdin. stream-json writes a line for each
    // event, so the runner can post the agent's messages as it writes them.
    const args = ["exec", "--output-format", "stream-json"];
    // A container is disposable, so a run skips every permission prompt
    // unless the agent sets an autonomy level.
    if (typeof agent.autonomy === "string") args.push("--auto", agent.autonomy);
    else args.push("--skip-permissions-unsafe");
    if (typeof agent.model === "string") args.push("--model", agent.model);
    if (typeof agent.effort === "string") args.push("--reasoning-effort", agent.effort);
    args.push("--append-system-prompt", systemPrompt);
    args.push("--settings", await settingsFile(agent, dataDir));
    return args;
  },
  resume: (sessionId) => ["--session-id", sessionId],
  compact: async ({ agent }, { dataDir }, sessionId, focus) =>
    compactCall(sessionId, await settingsFile(agent, dataDir), focus),
  // Droid's interactive interface has no flags for the model or the
  // reasoning effort, so the session keeps the ones it ran with. A person
  // is there to answer its permission prompts.
  interactive: async (sessionId, agent, { systemPrompt, dataDir }) => {
    const argv = ["droid", "--resume", sessionId];
    if (typeof agent.autonomy === "string") argv.push("--auto", agent.autonomy);
    if (systemPrompt) argv.push("--append-system-prompt", systemPrompt);
    argv.push("--settings", await settingsFile(agent, dataDir));
    return { argv };
  },
  // A run that succeeds ends with a completion event. A run that fails ends
  // with an error event instead, and exits with code 1.
  parse: (stdout) => {
    const lines = stdout.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const event = parseLine(lines[i]!);
      // Droid reports no version, cost or context window. Its usage is the
      // whole run's, not the context in use, so only the turns are kept.
      if (event?.type === "completion") {
        const turns = event.numTurns ?? event.num_turns;
        return {
          result: event.finalText,
          sessionId: event.session_id,
          stats: typeof turns === "number" ? { turns } : {},
        };
      }
      if (event?.type === "error") return { result: event.message, isError: true, sessionId: event.session_id };
    }
    return undefined;
  },
  // Droid runs each subagent in a process of its own, so this output has
  // only the main session's messages. A subagent shows as a Task tool call.
  // The conversation sees that the agent is thinking, but not its thoughts.
  message: (line) => {
    const event = parseLine(line);
    if (event?.type === "reasoning") return "Thinking...";
    return event?.type === "message" && event.role === "assistant" ? event.text : undefined;
  },
  model: (line) => {
    const event = parseLine(line);
    return event?.type === "system" && event.subtype === "init" ? event.model : undefined;
  },
  session: (line) => parseLine(line)?.session_id,
  tools: (line) => {
    const event = parseLine(line);
    return event?.type === "tool_call" && event.toolName
      ? [{ name: event.toolName, input: event.parameters }]
      : [];
  },
};

export default droid;

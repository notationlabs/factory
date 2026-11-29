import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { RuntimeRunner } from "@notation/factory";

/** One line of Cursor Agent's stream-json output. */
type StreamEvent = {
  type?: string;
  subtype?: string;
  model?: string;
  result?: string;
  is_error?: boolean;
  session_id?: string;
  message?: { content?: { type: string; text?: string }[] };
  tool_call?: Record<string, { args?: unknown; name?: string; arguments?: unknown } | undefined>;
};

const parseLine = (line: string): StreamEvent | undefined => {
  if (!line.startsWith("{")) return undefined;
  try {
    return JSON.parse(line) as StreamEvent;
  } catch {
    return undefined;
  }
};

/** Merges `settings` into the CLI's one config for the user, which it reads from `configDir`. */
const writeSettings = async (settings: Record<string, unknown>, configDir: string) => {
  const path = join(configDir, "cli-config.json");
  await mkdir(dirname(path), { recursive: true });
  let current: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) current = parsed as Record<string, unknown>;
  } catch {
    // The CLI creates the file itself when it has never run.
  }
  await writeFile(
    path,
    `${JSON.stringify({ version: 1, editor: { vimMode: false }, permissions: { allow: [], deny: [] }, ...current, ...settings }, null, 2)}\n`,
  );
};

/** How the runner runs Cursor Agent. Containers import it with no packages, so it imports only Node's. */
const cursor: RuntimeRunner = {
  command: "agent",
  name: "Cursor Agent",
  configDir: ".cursor",
  // The CLI reads its config and keeps its chats in CURSOR_CONFIG_DIR.
  configEnv: (dir) => ({ CURSOR_CONFIG_DIR: dir }),
  transcripts: "chats",
  args: async (run, { configDir }) => {
    const { agent } = run;
    // stream-json writes a line for each event, so the runner can post the
    // agent's messages as it writes them.
    const args = [
      "-p",
      "--output-format",
      "stream-json",
      "--force",
      "--trust",
      "--sandbox",
      "disabled",
      "--disable-auto-update",
    ];
    if (typeof agent.model === "string") args.push("--model", agent.model);
    if (agent.mode === "plan" || agent.mode === "ask") args.push("--mode", agent.mode);
    if (agent.settings && typeof agent.settings === "object") await writeSettings(agent.settings as Record<string, unknown>, configDir);
    return args;
  },
  // Print mode reads the prompt from stdin when it has no prompt argument.
  // The CLI has no public flag for a system prompt, so the runner's prompt,
  // then the agent's, come before the conversation's messages.
  input: ({ prompt, systemPrompt }) => `${systemPrompt}\n\n${prompt}`,
  resume: (sessionId) => ["--resume", sessionId],
  interactive: async (sessionId, agent, { configDir }) => {
    const argv = ["agent", "--resume", sessionId];
    if (typeof agent.model === "string") argv.push("--model", agent.model);
    if (agent.mode === "plan" || agent.mode === "ask") argv.push("--mode", agent.mode);
    if (agent.settings && typeof agent.settings === "object") await writeSettings(agent.settings as Record<string, unknown>, configDir);
    return { argv };
  },
  // A run that succeeds ends with a result event. A run that fails writes
  // the error to stderr and exits non-zero, with no result event.
  parse: (stdout) => {
    const lines = stdout.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const event = parseLine(lines[i]!);
      if (event?.type !== "result") continue;
      // The init event names the model for people, such as "Composer 2.5".
      // The CLI reports no version, turns, cost or context.
      const model = lines
        .slice(0, i)
        .map(parseLine)
        .find((e) => e?.type === "system" && e.subtype === "init")?.model;
      return { result: event.result, isError: event.is_error, sessionId: event.session_id, stats: model ? { modelName: model } : {} };
    }
    return undefined;
  },
  // The message before a tool call carries model_call_id. It is that
  // message: the runner doesn't pass --stream-partial-output, so nothing
  // earlier in the stream has the same text. A subagent's text is nested
  // in the task tool's result, so it isn't an assistant message. A
  // thinking event has no text the conversation should see.
  message: (line) => {
    const event = parseLine(line);
    if (event?.type === "thinking") return "Thinking...";
    if (event?.type !== "assistant") return undefined;
    const text = (event.message?.content ?? []).flatMap((block) => (block.type === "text" && block.text ? [block.text] : []));
    return text.length ? text.join("\n\n") : undefined;
  },
  model: (line) => {
    const event = parseLine(line);
    return event?.type === "system" && event.subtype === "init" ? event.model : undefined;
  },
  session: (line) => parseLine(line)?.session_id,
  // Each tool call is in the output twice, once as it starts and once as it
  // completes. Its one key names the tool, such as `shellToolCall`. Other
  // tools, such as an MCP server's, are under `function`, with their own name.
  tools: (line) => {
    const event = parseLine(line);
    if (event?.type !== "tool_call" || event.subtype !== "started" || !event.tool_call) return [];
    return Object.entries(event.tool_call).flatMap(([key, call]) => {
      if (!call) return [];
      if (key === "function") return call.name ? [{ name: call.name, input: call.arguments }] : [];
      return [{ name: key.replace(/ToolCall$/, ""), input: call.args }];
    });
  },
};

export default cursor;

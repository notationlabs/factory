import { mkdtempSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEntry, RunStats, RuntimeOutput, RuntimeRunner } from "@notation/factory";

// Claude Code removes CLAUDE_CODE_OAUTH_TOKEN from the commands the agent runs, so
// a `claude` started by one of them isn't signed in. Claude Code runs CLAUDE_ENV_FILE
// before each command, so exporting the token there puts it back.
function envFile(): Record<string, string> {
  const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  if (!token) return {};
  const file = join(mkdtempSync(join(tmpdir(), "claude-env-")), "env.sh");
  writeFileSync(file, `export CLAUDE_CODE_OAUTH_TOKEN='${token.replaceAll("'", "'\\''")}'\n`, { mode: 0o600 });
  return { CLAUDE_ENV_FILE: file };
}

/**
 * Marks Claude Code's onboarding as done and the worktree as trusted in the
 * config directory's `.claude.json`, and keeps the file's other entries. The
 * container loses the file when it sleeps, and without these entries the
 * interactive CLI asks for a theme and whether to trust the folder.
 */
async function skipPrompts(configDir: string, cwd: string) {
  const path = join(configDir, ".claude.json");
  const config = await readFile(path, "utf8")
    .then((text) => JSON.parse(text) as Record<string, any>)
    .catch(() => ({}) as Record<string, any>);
  config.hasCompletedOnboarding = true;
  config.theme ??= "auto";
  config.projects = { ...config.projects, [cwd]: { ...config.projects?.[cwd], hasTrustDialogAccepted: true } };
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}

/**
 * The agent's settings, with Claude Code's own commit trailer and pull
 * request footer turned off unless the agent's settings set them.
 * `includeCoAuthoredBy` is the older setting for both.
 */
const settingsOf = (agent: AgentEntry) => {
  const settings = (agent.settings ?? {}) as Record<string, unknown>;
  if ("includeCoAuthoredBy" in settings) return settings;
  return { ...settings, attribution: { commit: "", pr: "", ...(settings.attribution as object | undefined) } };
};

/** One line of Claude Code's stream-json output. */
type StreamEvent = {
  type?: string;
  subtype?: string;
  model?: string;
  result?: string;
  is_error?: boolean;
  api_error?: string;
  rate_limit_info?: { status?: string; rateLimitType?: string; resetsAt?: number };
  api_error_params?: { rate_limit_info?: StreamEvent["rate_limit_info"] };
  session_id?: string;
  parent_tool_use_id?: string | null;
  claude_code_version?: string;
  num_turns?: number;
  total_cost_usd?: number;
  modelUsage?: Record<string, { contextWindow?: number }>;
  compact_result?: string;
  compact_error?: string;
  compact_metadata?: { pre_tokens?: number; post_tokens?: number };
  /** The background work that's running, in a background_tasks_changed event. */
  tasks?: unknown[];
  message?: {
    content?: { type: string; text?: string; name?: string; input?: unknown }[];
    usage?: Usage;
  };
};

type Usage = {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  output_tokens?: number;
};

const parseLine = (line: string): StreamEvent | undefined => {
  if (!line.startsWith("{")) return undefined;
  try {
    return JSON.parse(line) as StreamEvent;
  } catch {
    return undefined;
  }
};

const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

// Claude Code 2.1.358 repeats the rejected window on the assistant's API error.
// An earlier turn or a subagent may have hit a limit that the main turn didn't.
const usageLimit = (events: StreamEvent[], last: StreamEvent) => {
  if (!last.is_error || (last.api_error && last.api_error !== "usage_limit_reached")) return;
  let limit: StreamEvent["rate_limit_info"];
  for (let i = events.lastIndexOf(last) - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type === "result") break;
    if (event.parent_tool_use_id) continue;
    limit = event.type === "rate_limit_event" ? event.rate_limit_info : event.api_error_params?.rate_limit_info;
    if (limit) break;
  }
  const rejected = limit?.status === "rejected" &&
    ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"].includes(limit.rateLimitType ?? "");
  if (!last.api_error && !rejected) return;
  const seconds = count(limit?.resetsAt);
  return limit?.status === "rejected" && seconds ? { resetsAt: seconds * 1000 } : {};
};

/**
 * The run's stats from Claude Code's output. The init event has the CLI's
 * version, and the model whose context window counts. The last result has the
 * cost so far and each model's context window. Each result has the turns
 * since the one before it. The context in use is the last request's input and
 * output, from the main session's last assistant message.
 */
const stats = (events: StreamEvent[], results: StreamEvent[]): RunStats => {
  const result = results.at(-1)!;
  const init = events.find((e) => e.type === "system" && e.subtype === "init");
  const last = events.filter((e) => e.type === "assistant" && !e.parent_tool_use_id && e.message?.usage).at(-1)?.message?.usage;
  const usage = result.modelUsage ?? {};
  const window = count((init?.model && usage[init.model]?.contextWindow) || Object.values(usage)[0]?.contextWindow);
  const used = last
    ? (last.input_tokens ?? 0) + (last.cache_creation_input_tokens ?? 0) + (last.cache_read_input_tokens ?? 0) + (last.output_tokens ?? 0)
    : undefined;
  const turns = results.some((e) => count(e.num_turns) !== undefined)
    ? results.reduce((sum, e) => sum + (count(e.num_turns) ?? 0), 0)
    : undefined;
  const cost = count(result.total_cost_usd);
  return {
    ...(init?.claude_code_version && { version: init.claude_code_version }),
    ...(used && { contextUsed: used }),
    ...(window && { contextWindow: window }),
    ...(turns !== undefined && { turns }),
    ...(cost !== undefined && { costUsd: cost }),
  };
};

/**
 * What `/compact` did. Claude Code writes a compact_boundary event once it
 * has compacted the session. Without one, the result says why it didn't,
 * such as when the session is too short.
 */
const parseCompaction = (stdout: string): RuntimeOutput | undefined => {
  const output = claude.parse(stdout);
  if (!output) return undefined;
  const events = stdout.split("\n").flatMap((line) => parseLine(line) ?? []);
  const failed = events.find((e) => e.compact_result === "failed");
  if (failed) return { ...output, isError: true, result: output.result || failed.compact_error };
  // The command isn't a turn of the agent's.
  const { turns: _, ...stats } = output.stats ?? {};
  const sizes = events.filter((e) => e.type === "system" && e.subtype === "compact_boundary").at(-1);
  if (!sizes) return { ...output, stats };
  const before = count(sizes.compact_metadata?.pre_tokens);
  const after = count(sizes.compact_metadata?.post_tokens);
  return {
    ...output,
    stats,
    compaction: {
      ...(before !== undefined && { before }),
      ...(after !== undefined && { after, note: "The new size leaves out the system prompt and the tools." }),
    },
  };
};

/**
 * Claude Code gives the agent another turn when its background work ends, and
 * writes a result for each turn. The runner posts only one of them.
 */
const BACKGROUND_PROMPT = `When background work that you started ends, you get another turn. Your reply is then the message that ends that turn, and it replaces the one before it. If the work doesn't change your answer, such as when a dev server stops, repeat your whole previous reply exactly.`;

/** How the runner runs Claude Code. Containers import it with no packages, so it imports only Node's. */
const claude: RuntimeRunner = {
  command: "claude",
  name: "Claude Code",
  configDir: ".claude",
  configEnv: (dir) => ({ CLAUDE_CONFIG_DIR: dir }),
  homeFiles: [".claude.json"],
  transcripts: "projects",
  args: async (run, { systemPrompt }) => {
    const { agent } = run;
    // Print mode reads the prompt from stdin. stream-json writes a line for
    // each event, so the runner can post the agent's messages as it writes
    // them. It needs --verbose in print mode.
    const args = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--dangerously-skip-permissions",
    ];
    if (typeof agent.model === "string") args.push("--model", agent.model);
    if (typeof agent.effort === "string") args.push("--effort", agent.effort);
    // A resumed session otherwise reuses the system prompt recorded on its
    // first request, so it never sees a changed runner or agent prompt.
    args.push("--system-prompt-snapshot", "off", "--append-system-prompt", `${systemPrompt}\n\n${BACKGROUND_PROMPT}`);
    args.push("--settings", JSON.stringify(settingsOf(agent)));
    return args;
  },
  resume: (sessionId) => ["--resume", sessionId],
  // Print mode runs a prompt that starts with /compact as the command.
  compact: async (run, context, sessionId, focus) => ({
    args: [...(await claude.args(run, context)), "--resume", sessionId],
    input: focus ? `/compact ${focus}` : "/compact",
    parse: parseCompaction,
  }),
  // The interactive session drops the runner's headless system prompt, and
  // keeps the agent's own.
  interactive: async (sessionId, agent, { systemPrompt, configDir, cwd }) => {
    await skipPrompts(configDir, cwd);
    const argv = ["claude", "--resume", sessionId];
    if (typeof agent.model === "string") argv.push("--model", agent.model);
    if (typeof agent.effort === "string") argv.push("--effort", agent.effort);
    argv.push("--system-prompt-snapshot", "off");
    if (systemPrompt) argv.push("--append-system-prompt", systemPrompt);
    argv.push("--settings", JSON.stringify(settingsOf(agent)));
    return { argv };
  },
  parse: (stdout) => {
    const events = stdout.split("\n").flatMap((line) => parseLine(line) ?? []);
    const results = events.filter((e) => e.type === "result");
    const last = results.at(-1);
    if (!last) return undefined;
    // The turn after some background work ends can have no text, and its
    // result is then empty. The reply is the last one that the agent wrote.
    const reply = last.is_error ? last : (results.filter((e) => e.result?.trim()).at(-1) ?? last);
    const limit = usageLimit(events, last);
    return {
      ...(limit && { usageLimit: limit }),
      result: reply.result,
      ...(reply !== last && { earlier: true }),
      isError: reply.is_error,
      sessionId: last.session_id,
      stats: stats(events, results),
    };
  },
  // Claude Code writes a turn's result while the turn's background commands
  // still run, and starts another turn, with an init event, once they end.
  finished: () => {
    let answered = false;
    let working = false;
    return (line) => {
      const event = parseLine(line);
      if (event?.type === "result") answered = true;
      if (event?.type === "system" && event.subtype === "init") answered = false;
      if (event?.type === "system" && event.subtype === "background_tasks_changed") working = !!event.tasks?.length;
      return answered && !working;
    };
  },
  // A message with a parent tool use is a subagent's, which the conversation
  // doesn't see. The conversation sees that the agent is thinking, but not
  // its thoughts.
  message: (line) => {
    const event = parseLine(line);
    if (event?.type !== "assistant" || event.parent_tool_use_id) return undefined;
    const content = event.message?.content ?? [];
    const text = content.flatMap((block) => (block.type === "text" && block.text ? [block.text] : []));
    if (text.length) return text.join("\n\n");
    return content.some((block) => block.type === "thinking" || block.type === "redacted_thinking") ? "Thinking..." : undefined;
  },
  model: (line) => {
    const event = parseLine(line);
    return event?.type === "system" && event.subtype === "init" ? event.model : undefined;
  },
  session: (line) => parseLine(line)?.session_id,
  // Subagents' tool calls are in the output too, with a parent tool use.
  tools: (line) => {
    const event = parseLine(line);
    if (event?.type !== "assistant") return [];
    return (event.message?.content ?? []).flatMap((block) =>
      block.type === "tool_use" && block.name ? [{ name: block.name, input: block.input }] : [],
    );
  },
  env: {
    DISABLE_AUTOUPDATER: "1",
    // Claude Code otherwise stops background subagents 10 minutes after the
    // agent's last turn. The run's own time limit still applies.
    CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: process.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS ?? "0",
    ...envFile(),
  },
};

export default claude;

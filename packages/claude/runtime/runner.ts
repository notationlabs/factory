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
  session_id?: string;
  parent_tool_use_id?: string | null;
  claude_code_version?: string;
  num_turns?: number;
  total_cost_usd?: number;
  modelUsage?: Record<string, { contextWindow?: number }>;
  compact_result?: string;
  compact_error?: string;
  compact_metadata?: { pre_tokens?: number; post_tokens?: number };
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

/**
 * The run's stats from Claude Code's output. The init event has the CLI's
 * version, and the model whose context window counts. The result has the turns, the cost and each model's
 * context window. The context in use is the last request's input and
 * output, from the main session's last assistant message.
 */
const stats = (events: StreamEvent[], result: StreamEvent): RunStats => {
  const init = events.find((e) => e.type === "system" && e.subtype === "init");
  const last = events.filter((e) => e.type === "assistant" && !e.parent_tool_use_id && e.message?.usage).at(-1)?.message?.usage;
  const usage = result.modelUsage ?? {};
  const window = count((init?.model && usage[init.model]?.contextWindow) || Object.values(usage)[0]?.contextWindow);
  const used = last
    ? (last.input_tokens ?? 0) + (last.cache_creation_input_tokens ?? 0) + (last.cache_read_input_tokens ?? 0) + (last.output_tokens ?? 0)
    : undefined;
  const turns = count(result.num_turns);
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
    args.push("--system-prompt-snapshot", "off", "--append-system-prompt", systemPrompt);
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
    const lines = stdout.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const event = parseLine(lines[i]!);
      if (event?.type !== "result") continue;
      const events = lines.slice(0, i).flatMap((line) => parseLine(line) ?? []);
      return { result: event.result, isError: event.is_error, sessionId: event.session_id, stats: stats(events, event) };
    }
    return undefined;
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
  env: { DISABLE_AUTOUPDATER: "1", ...envFile() },
};

export default claude;

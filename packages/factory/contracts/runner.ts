import type { Run } from "../router/run.ts";

/**
 * A plugin's runner module is TypeScript that the hub serves to its
 * containers, and the runner imports for the runs that need it. A
 * container has no packages, so the module imports only Node's built-ins,
 * and types. Its default export is a `RuntimeRunner` or a `CodeHostRunner`.
 */

/** What the runner gives a runtime for one run. */
export type RunContext = {
  /** The run's worktree. */
  cwd: string;
  /**
   * The conversation's messages that the agent hasn't seen, which the
   * runner reads when the run starts. The runner writes it to the CLI's
   * stdin, since a whole thread can be longer than one argument may be.
   */
  prompt: string;
  /** The runner's system prompt, followed by the agent's own. */
  systemPrompt: string;
  /** The runner's state directory, `/data`. */
  dataDir: string;
  /** The agent's config directory, which the CLI reads in place of `~/<configDir>`. */
  configDir: string;
};

/** A tool that the agent called: the tool's name, and its input as the CLI wrote it. The runner logs the input's main argument, such as a shell command or a file's path. */
export type ToolCall = { name: string; input?: unknown };

/**
 * What a runtime's CLI reported about a run, for the footer that the router
 * adds to the run's reply. A runtime leaves out what its CLI doesn't report.
 */
export type RunStats = {
  /** The runtime CLI's version. */
  version?: string;
  /** The tokens in the context window at the end of the run. */
  contextUsed?: number;
  /** The model's context window, in tokens. */
  contextWindow?: number;
  turns?: number;
  costUsd?: number;
};

/** The command that opens a runtime's interactive interface. `env` is added to the runner's environment for the CLI. */
export type Interactive = { argv: string[]; env?: Record<string, string> };

/**
 * What the runner gives a runtime to open its interactive interface.
 * `systemPrompt` is the agent's own `systemPrompt` from `.factory/`, if it
 * has one. It leaves out the runner's system prompt, which is for headless
 * runs.
 */
export type InteractiveContext = Pick<RunContext, "cwd" | "dataDir" | "configDir"> & { systemPrompt?: string };

/**
 * What compacting a session did. `before` and `after` are the session's
 * context in tokens, if the CLI reports them. `note` is a sentence that the
 * reply adds, such as what `after` leaves out.
 */
export type Compaction = { before?: number; after?: number; note?: string };

/**
 * What a runtime's CLI said at the end of a run. `compaction` is set when
 * the CLI compacted the session because of `compact`. `earlier` is set when
 * the CLI's last turn had no text, so `result` is from a turn before it. It
 * is a conversation's reply, but not a job's answer, since the last turn may
 * have changed the answer.
 */
export type RuntimeOutput = {
  /** The account ran out of usage. The reset time, if known, is in milliseconds since the epoch. */
  usageLimit?: { resetsAt?: number };
  result?: string; earlier?: boolean; isError?: boolean; sessionId?: string; stats?: RunStats; compaction?: Compaction;
};

/**
 * How the runner has a CLI compact a session. The runner writes `input` to
 * the CLI's stdin and closes it. With `respond`, stdin stays open, and the
 * runner calls `respond` with each line of the CLI's output. It writes the
 * text that `respond` returns, and closes stdin once it returns null.
 * `parse` reads the output as `RuntimeRunner.parse` does.
 */
export type CompactCall = {
  args: string[];
  input: string;
  respond?(line: string): string | null | undefined;
  parse(stdout: string): RuntimeOutput | undefined;
};

/** How the runner runs a runtime's CLI: a runtime's runner module. */
export type RuntimeRunner = {
  /** The command the image must have. */
  command: string;
  /** The CLI's name, for errors. */
  name: string;
  /** The CLI's config directory, relative to the home, such as `.claude`. */
  configDir: string;
  /**
   * The environment that has the CLI read `dir` as its config directory.
   * The runner gives each agent a directory of its own. Without it, the
   * agents of the runtime share `~/<configDir>`.
   */
  configEnv?(dir: string): Record<string, string>;
  /**
   * Files that the CLI reads from the home, but from its config directory
   * once `configEnv` moves it, such as Claude Code's `.claude.json`. The
   * runner writes `~/<file>` to the agent's config directory.
   */
  homeFiles?: string[];
  /**
   * The trailer that the CLI adds to its commits, if the CLI has no setting
   * to turn it off. The runner removes it from the CLI's `git commit`
   * commands. A CLI with a setting turns it off in `args` and `interactive`.
   */
  commitTrailer?: string;
  /** Where the CLI keeps its sessions' transcripts, relative to its config directory. */
  transcripts: string;
  /** Returns paths relative to the transcript directory for CLIs that group sessions by date. */
  transcriptPaths?(dir: string, sessionId: string): Promise<string[]>;
  /** Reads the model and effort for this run from the session transcript. startedAt is in Unix milliseconds. */
  transcriptSettings?(dir: string, sessionId: string, startedAt: number): Promise<{ model: string; effort?: string } | undefined>;
  /** A vault secret the CLI refreshes in a file relative to its config directory. */
  credential?: { env: string; file: string; valid(value: string): boolean };
  /** The CLI's arguments for a run. */
  args(run: Run, context: RunContext): Promise<string[]>;
  /** What the runner writes to the CLI's stdin. Without it, the runner writes the prompt. */
  input?(context: RunContext): string;
  /** The arguments that resume a session. */
  resume(sessionId: string): string[];
  /**
   * How to compact the session `sessionId`, for a run whose message asks for
   * it. `focus` is what the message says to keep. Without `compact`, the
   * runner replies that the CLI can't do it.
   */
  compact?(run: Run, context: RunContext, sessionId: string, focus?: string): Promise<CompactCall>;
  /**
   * The command that opens the CLI's interactive interface on `sessionId`,
   * for `factory container resume`. It passes the agent's model, effort and
   * settings as `args` does, where the interactive CLI takes them. The
   * runner runs it in the session's worktree, with the agent's config
   * directory. Without it, the runtime's sessions can't be resumed.
   */
  interactive?(sessionId: string, agent: Run["agent"], context: InteractiveContext): Interactive | Promise<Interactive>;
  /**
   * Reads the CLI's output, and returns its final result. Returns undefined
   * if the output has no final result. Without `finished`, the runner also
   * calls it with each line of the output while the CLI runs, and stops the
   * CLI shortly after a line that it returns a result for.
   */
  parse(stdout: string): RuntimeOutput | undefined;
  /**
   * For a CLI that can keep working after it writes a result, such as to wait
   * for background commands. The runner calls it once for each run. It
   * returns a function that the runner calls with each line of the output,
   * and that returns whether the CLI has finished its work as of that line.
   * The runner stops a CLI that doesn't exit shortly after it has finished.
   */
  finished?(): (line: string) => boolean;
  /**
   * Reads one line of the CLI's output while it runs, and returns the text
   * of the agent's message on that line, if it has one. The runner posts
   * each message in place of the last, until the final reply replaces
   * them. Without it, the runner posts only the final reply.
   */
  message?(line: string): string | undefined;
  /**
   * Reads one line of the CLI's output while it runs, and returns the
   * model's id, if the line has it. The runner shows the model
   * under the agent's messages.
   */
  model?(line: string): string | undefined;
  /**
   * Reads one line of the CLI's output while it runs, and returns the
   * session's id, if the line has it. The runner saves the session during
   * the run once it knows the id, so a run that is lost can be resumed.
   * Without it, the runner saves a new session only at the end of the run.
   */
  session?(line: string): string | undefined;
  /**
   * Reads one line of the CLI's output while it runs, and returns the tools
   * that the agent called on that line. The runner logs each one to the
   * container's logs.
   */
  tools?(line: string): ToolCall[];
  /** Extra environment for the CLI. */
  env?: Record<string, string>;
};

/**
 * How the runner reaches the code host: the code host's runner module. Runs
 * get the path of a file that holds the repo's token, as
 * `FACTORY_TOKEN_FILE`, which the router refreshes during long runs.
 */
export type CodeHostRunner = {
  /** The URL that the runner clones `repo` from. */
  cloneUrl(repo: string): string;
  /** Git's options that authenticate one command with `token`, without keeping it in the repo's config. */
  gitAuth(token: string): string[];
  /**
   * Sets up git, and the code host's CLI if the image has it, to read the
   * token in `FACTORY_TOKEN_FILE`. `bin` is first on the agent's PATH, for
   * wrappers. The runner calls it once for each version of the module.
   */
  setup(context: { bin: string }): Promise<void>;
};

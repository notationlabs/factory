import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { out, type Style } from "./style.ts";

/** The `node_modules/.bin` of `dir` and of each directory above it. */
const binDirs = (dir: string): string[] => [
  join(dir, "node_modules", ".bin"),
  ...(dirname(dir) === dir ? [] : binDirs(dirname(dir))),
];

/**
 * The variables that keep a command's output in colour when `style` colours
 * Factory's own. A `loadEnv` such as `op run` pipes the output to mask the
 * secrets in it, so the command can't tell that it ends up in a terminal.
 */
export const colourEnv = (style: Style): NodeJS.ProcessEnv =>
  process.env.FORCE_COLOR === undefined && style("bold", "x") !== "x" ? { FORCE_COLOR: "1" } : {};

/**
 * Runs `command` in a shell, with the terminal's input and output. As in a
 * `package.json` script, the command can name the programs that are installed
 * in `cwd` or in a directory above it.
 */
export const shell = async (command: string, cwd = process.cwd()) => {
  await runShell(command, cwd, "inherit");
};

/** Runs `command` as `shell` does, but returns what it prints to stdout. */
export const shellOutput = (command: string, cwd = process.cwd()) => runShell(command, cwd, "pipe");

const runShell = (command: string, cwd: string, stdout: "inherit" | "pipe") =>
  new Promise<string>((resolve, reject) => {
    const env = { ...process.env, ...(stdout === "inherit" && colourEnv(out)), PATH: [...binDirs(cwd), process.env.PATH].join(delimiter) };
    const child = spawn(command, { cwd, env, shell: true, stdio: ["inherit", stdout, "inherit"] });
    let printed = "";
    child.stdout?.setEncoding("utf8").on("data", (text) => (printed += text));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve(printed)
        : reject(new Error(`${command} exited with ${code}`)),
    );
  });

/** Runs a program and returns its output. */
export const output = (file: string, args: string[], cwd = process.cwd()) =>
  new Promise<string>((resolve, reject) =>
    execFile(file, args, { cwd }, (error, stdout, stderr) =>
      error
        ? reject(new Error(`${file} ${args.join(" ")}: ${stderr.trim() || error.message}`))
        : resolve(stdout.trim()),
    ),
  );

export const openBrowser = (url: string) => {
  const cmd =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "explorer"
        : "xdg-open";
  execFile(cmd, [url], () => {});
};

/** A hub's `factory.config.ts`. */
export type HubConfig = {
  /** A command prefix that sets credentials in the environment, such as `op run --env-file .env --`. */
  loadEnv?: string;
  /** The URL of the hub's router, which `factory infra status` and `replay` call. Without it, they call the hub that you've signed in to. */
  router?: string;
};

/** An outpost's `.factory/config.ts`. */
export type OutpostCliConfig = {
  /** The outpost's repo, as `owner/name`, when its git remote doesn't name it. */
  repo?: string;
  /** The ID of the hub's GitHub App for each GitHub connection that `.factory/infra.ts` uses, by connection name. */
  githubApps?: Record<string, number>;
  /** The URL of the hub's router, which `factory container ssh` and `resume`, and `factory infra status` and `replay`, call. Without it, they use the hubs that you've signed in to. */
  hub?: string;
};

/** Reads the default export of the config file at `file`, if there is one. */
export const loadConfig = async <T>(file: string): Promise<T> => {
  if (!existsSync(file)) return {} as T;
  return ((await import(pathToFileURL(file).href)).default ?? {}) as T;
};

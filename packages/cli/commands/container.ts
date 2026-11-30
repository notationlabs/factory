import { createInterface } from "node:readline/promises";
import type { Instance, ShellRequest } from "@notation/factory";
import {
  type InstancesResult,
  instanceName,
  type LeaseAccess,
  type LeaseRequest,
  type ServesResult,
  type SessionInfo,
  type SessionsResult,
} from "@notation/factory/router";
import { chosenHub, findHub, parseSession } from "./hub.ts";
import { connect } from "./lease.ts";
import { admin, adminIfSignedIn, knownHubs, signedInHubs, withLeaseToken } from "./operator.ts";
import { outpostConfig, outpostDir, outpostRepo } from "./repo.ts";
import type { OutpostCliConfig } from "./shell.ts";

export type SshArgs = {
  repo?: string;
  container?: string;
  branch?: string;
  conversation?: string;
  hub?: string;
  /** What follows `--`, which runs instead of a shell. */
  command?: string[];
};

export type ResumeArgs = { session?: string; repo?: string; hub?: string };

/** Reads `--<name> <value>` flags from `names`, and at most `positionals` other arguments, from `args`. */
const parseFlags = (args: string[], names: string[], positionals: number) => {
  const values: Record<string, string> = {};
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.startsWith("--")) {
      const name = arg.slice(2);
      if (!names.includes(name)) throw new Error(`${arg} isn't a flag of this command.`);
      const value = args[++i];
      if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value.`);
      if (name in values) throw new Error(`${arg} is given twice.`);
      values[name] = value;
    } else {
      rest.push(arg);
    }
  }
  if (rest.length > positionals) throw new Error(`This command doesn't take ${rest.slice(positionals).join(" ")}.`);
  return { values, rest };
};

/** The arguments of `factory container ssh`, which are those after `ssh`. */
export const parseSshArgs = (args: string[]): SshArgs => {
  const split = args.indexOf("--");
  const own = split === -1 ? args : args.slice(0, split);
  const command = split === -1 ? undefined : args.slice(split + 1);
  if (command && !command.length) throw new Error("Give a command after --, or leave out -- to open a shell.");
  const { values } = parseFlags(own, ["repo", "container", "branch", "conversation", "hub"], 0);
  if (values.branch && values.conversation) throw new Error("Pass --branch or --conversation, not both.");
  return { ...values, ...(command && { command }) };
};

/** The arguments of `factory container resume`, which are those after `resume`. */
export const parseResumeArgs = (args: string[]): ResumeArgs => {
  const { values, rest } = parseFlags(args, ["repo", "hub"], 1);
  return { ...values, ...(rest[0] && { session: rest[0] }) };
};

/** The 0-based index of the item that `answer` picks from `count` numbered from 1, if it picks one. */
export const parseChoice = (answer: string, count: number) => {
  const n = Number(answer.trim());
  return Number.isInteger(n) && n >= 1 && n <= count ? n - 1 : undefined;
};

/** Asks which of `items` to use, by number. Throws if the terminal can't answer, naming `instead`. */
const choose = async <T>(question: string, items: T[], label: (item: T) => string, instead: string): Promise<T> => {
  items.forEach((item, i) => console.error(`  ${i + 1}. ${label(item)}`));
  if (!process.stdin.isTTY) throw new Error(`${question} The terminal can't answer, so ${instead}.`);
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  // readline takes Ctrl+C from the process while it's open, and without this listener only pauses.
  prompt.on("SIGINT", () => process.exit(130));
  try {
    for (;;) {
      const index = parseChoice(await prompt.question(`${question} [1-${items.length}] `), items.length);
      if (index !== undefined) return items[index]!;
    }
  } finally {
    // The connection's command takes the terminal's input next.
    prompt.close();
  }
};

/** The outpost's repo and `.factory/config.ts`. Outside an outpost, `--repo` is enough, and there's no config. */
const outpost = async (given?: string): Promise<{ repo: string; config: OutpostCliConfig }> => {
  let dir: string;
  try {
    dir = await outpostDir();
  } catch (error) {
    if (given) return { repo: given, config: {} };
    throw error;
  }
  const config = await outpostConfig(dir);
  return { repo: await outpostRepo(dir, given ?? config.repo), config };
};

/** `.factory/config.ts`, or no config outside an outpost or when it can't be read. */
const configIfAny = async (): Promise<OutpostCliConfig> => {
  try {
    return await outpostConfig(await outpostDir());
  } catch {
    return {};
  }
};

const servesPath = (repo: string) => `/admin/serves?repo=${encodeURIComponent(repo)}`;

const hubFor = async (repo: string, flag: string | undefined, config: OutpostCliConfig) =>
  findHub(repo, {
    flag,
    config: config.hub,
    signedIn: await signedInHubs(),
    ask: (hub) => admin<ServesResult>(hub, "GET", servesPath(repo)),
    askSignedIn: (hub) => adminIfSignedIn<ServesResult>(hub, "GET", servesPath(repo)),
  });

/** The container to use: `given`, or the outpost's only one. */
const pickContainer = (repo: string, containers: string[], given?: string) => {
  if (given) {
    if (!containers.includes(given)) {
      throw new Error(`The outpost of ${repo} has no container ${given}. Its containers are ${containers.join(", ") || "none"}.`);
    }
    return given;
  }
  if (containers.length === 1) return containers[0]!;
  if (!containers.length) throw new Error(`The outpost of ${repo} has no containers.`);
  throw new Error(`The outpost of ${repo} has the containers ${containers.join(", ")}. Pass --container <name>.`);
};

/**
 * Opens a shell in a container instance, or runs `command` in it, and sets
 * the process's exit code to the remote command's.
 */
export const containerSsh = async (args: SshArgs) => {
  const { repo, config } = await outpost(args.repo);
  const { hub, containers } = await hubFor(repo, args.hub, config);
  const container = pickContainer(repo, containers, args.container);
  let name: string;
  if (args.branch || args.conversation) name = instanceName(args.conversation ?? "", args.branch ? { branch: args.branch } : undefined);
  else {
    const query = `repo=${encodeURIComponent(repo)}&container=${encodeURIComponent(container)}`;
    const { instances } = await admin<InstancesResult>(hub, "GET", `/admin/instances?${query}`);
    if (!instances.length) {
      throw new Error(`No instance of ${container} in ${repo} has run yet. Pass --branch <branch> or --conversation <id>.`);
    }
    console.error(`The instances of ${container} in ${repo}:`);
    const picked = await choose<Instance>(
      "Which instance?",
      instances,
      (i) => `${i.name}${i.running ? " (running)" : ""}`,
      "pass --branch <branch> or --conversation <id>",
    );
    name = picked.name;
  }
  const request: Pick<ShellRequest, "repo" | "container" | "name" | "command"> = {
    repo,
    container,
    name,
    ...(args.command && { command: args.command }),
  };
  console.error(`Connecting to ${name} in ${container}…`);
  const access = await admin<LeaseAccess>(hub, "POST", "/admin/shell", request);
  process.exitCode = await connect(access, leaseCalls(hub, "/admin/shell", "/admin/release", access));
};

/**
 * The renewal and the release of `access`'s lease, which send its lease
 * token, so that neither needs the admin session or a sign-in.
 */
const leaseCalls = (hub: string, renewPath: string, releasePath: string, access: LeaseAccess) => {
  const { leaseToken } = access;
  if (!leaseToken) throw new Error("The hub answered without a lease token. It may need a newer version of Factory.");
  return {
    renew: (lease: string) => withLeaseToken<LeaseAccess>(hub, "POST", renewPath, leaseToken, { lease } satisfies LeaseRequest),
    release: (lease: string) => withLeaseToken(hub, "POST", releasePath, leaseToken, { lease } satisfies LeaseRequest),
  };
};

/** How long ago `at` was, such as `3h ago`. */
export const age = (at: number, now: number) => {
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
};

/** The session to resume, and its hub: from `<session>`, or picked from the repo's sessions. */
const findSession = async (args: ResumeArgs): Promise<{ hub: string; session: SessionInfo }> => {
  const parsed = args.session ? parseSession(args.session) : undefined;
  if (parsed?.hub) {
    const hub = chosenHub(parsed.hub, { flag: args.hub, config: (await configIfAny()).hub, known: await knownHubs() });
    return { hub, session: await admin<SessionInfo>(hub, "GET", `/admin/sessions/${parsed.id}`) };
  }
  const { repo, config } = await outpost(args.repo);
  const { hub } = await hubFor(repo, args.hub, config);
  if (parsed) return { hub, session: await admin<SessionInfo>(hub, "GET", `/admin/sessions/${parsed.id}`) };
  const { sessions } = await admin<SessionsResult>(hub, "GET", `/admin/sessions?repo=${encodeURIComponent(repo)}`);
  const resumable = sessions.filter((s) => s.resumable);
  if (!resumable.length) throw new Error(`${repo} has no sessions that can be resumed yet.`);
  console.error(`The sessions in ${repo}:`);
  const session = await choose(
    "Which session?",
    resumable,
    (s) => `${s.id}  ${s.agent} in ${s.container}, ${s.instance}${s.at ? `, last run ${age(s.at, Date.now())}` : ""}`,
    "pass the session's ID or URL",
  );
  return { hub, session };
};

/**
 * Opens the agent's interactive interface on a session, in its worktree,
 * and sets the process's exit code to the interface's.
 */
export const containerResume = async (args: ResumeArgs) => {
  const { hub, session } = await findSession(args);
  if (!session.resumable) throw new Error(`The session ${session.id} can't be resumed yet, because its runs haven't reported the agent's session.`);
  const path = `/admin/sessions/${encodeURIComponent(session.id)}`;
  console.error(`Resuming ${session.id}, ${session.agent} in ${session.container}, ${session.instance}…`);
  const access = await admin<LeaseAccess>(hub, "POST", `${path}/resume`, {});
  process.exitCode = await connect(access, leaseCalls(hub, `${path}/resume`, `${path}/release`, access));
};

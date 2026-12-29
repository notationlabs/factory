#!/usr/bin/env node
import { parseFlags, wantsHelp } from "../commands/args.ts";
import { containerResume, containerSsh, parseResumeArgs, parseSshArgs } from "../commands/container.ts";
import { infraDown, infraReplay, infraStatus, infraUp, infraUpgradeState } from "../commands/infra.ts";
import { parseJobsArgs, switchJobs } from "../commands/jobs.ts";
import { signInTo } from "../commands/operator.ts";
import { repoInstall, repoStatus } from "../commands/repo.ts";
import { err, out, printProblem, type Style } from "../commands/style.ts";
import { repoUninstall } from "../commands/uninstall.ts";

const usage = `Usage:
  factory infra up [--dry-run] [--credential <id>.<credential>@<hash>=<var>]
                                 deploy the hub in this directory, and have
                                 it deploy its repos again
  factory infra upgrade-state    upgrade the state store of the hub in this
                                 directory to its installed Notation version
  factory infra status [--hub <url>]
                                 show each repo's last deploy, and the
                                 failed deliveries
  factory infra replay [<delivery>] [--hub <url>]
                                 start the failed deliveries' runs again
  factory infra down [--dry-run] [--yes]
                                 show what the hub in this directory has
                                 deployed, ask, and destroy it
  factory infra sign-in <url>    sign in to the hub whose router is at <url>
  factory repo install [--repo <owner/name>]
                                 install the hub's GitHub Apps on this repo,
                                 and wait for its outpost to deploy
  factory repo uninstall [--repo <owner/name>] [--hub <url>]
                                 open the page to remove the hub's GitHub
                                 Apps from this repo, and wait for the hub
                                 to delete its outpost
  factory repo status [--repo <owner/name>]
                                 show how this repo's last deploy went
  factory container ssh [--repo <owner/name>] [--container <name>]
                        [--branch <branch> | --conversation <id>]
                        [--hub <url>] [-- <cmd...>]
                                 open a shell in a container instance, or
                                 run <cmd...> in it
  factory container resume [<session>] [--repo <owner/name>] [--hub <url>]
                                 open the agent's interactive interface on
                                 a session, by its ID or URL
  factory jobs pause [--repo <owner/name>] [--issue <number>] [--hub <url>]
                                 pause the jobs of an issue, or of the whole
                                 repo. Running agents finish their step
  factory jobs resume [--repo <owner/name>] [--issue <number>] [--hub <url>]
                                 continue the paused jobs

Add --help or -h to any command to print this, without running the command.`;

/** The usage with its heading and the commands' names styled. */
const styledUsage = (style: Style) =>
  usage
    .replace("Usage:", (heading) => style("bold", heading))
    .replace(/^  factory \w+ [\w-]+/gm, (name) => `  ${style(["cyan", "bold"], name.trim())}`);

const argv = process.argv.slice(2);
const [group, command, ...args] = argv;

const run = async () => {
  if (wantsHelp(argv)) {
    console.log(styledUsage(out));
    return;
  }
  if (group === "infra" && command === "up") {
    const { switches, lists } = parseFlags(args, { switches: ["dry-run"], lists: ["credential"] });
    return infraUp({ dryRun: switches.has("dry-run"), credentials: lists.credential });
  }
  if (group === "infra" && command === "upgrade-state") {
    parseFlags(args, {});
    return infraUpgradeState();
  }
  if (group === "infra" && command === "status") {
    return infraStatus({ hub: parseFlags(args, { values: ["hub"] }).values.hub });
  }
  if (group === "infra" && command === "replay") {
    const { values, rest } = parseFlags(args, { values: ["hub"], positionals: 1 });
    return infraReplay({ delivery: rest[0], hub: values.hub });
  }
  if (group === "infra" && command === "down") {
    const { switches } = parseFlags(args, { switches: ["dry-run", "yes"] });
    return infraDown({ dryRun: switches.has("dry-run"), yes: switches.has("yes") });
  }
  if (group === "infra" && command === "sign-in") {
    const [url] = parseFlags(args, { positionals: 1 }).rest;
    if (url) return signInTo(url);
  }
  if (group === "repo" && command === "install") return repoInstall({ repo: parseFlags(args, { values: ["repo"] }).values.repo });
  if (group === "repo" && command === "uninstall") return repoUninstall(parseFlags(args, { values: ["repo", "hub"] }).values);
  if (group === "repo" && command === "status") return repoStatus({ repo: parseFlags(args, { values: ["repo"] }).values.repo });
  if (group === "container" && command === "ssh") return containerSsh(parseSshArgs(args));
  if (group === "container" && command === "resume") return containerResume(parseResumeArgs(args));
  if (group === "jobs" && (command === "pause" || command === "resume")) return switchJobs(command, parseJobsArgs(args));
  console.error(styledUsage(err));
  process.exitCode = 1;
};

try {
  await run();
} catch (error) {
  printProblem(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

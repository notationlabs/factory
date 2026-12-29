import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import type { DeliveriesResult, ReplayResult, ReposResult } from "@notation/factory/router";
import { downPreview, planNodes } from "./down.ts";
import { operatorHub } from "./hub.ts";
import { admin, adminIfSignedIn, knownHubs } from "./operator.ts";
import { outpostConfigIfAny } from "./repo.ts";
import { type HubConfig, loadConfig, shell, shellOutput } from "./shell.ts";

const hubDir = () => {
  const dir = process.cwd();
  if (!existsSync(join(dir, "factory.infra.ts"))) {
    throw new Error(`There's no factory.infra.ts in ${dir}. Run this in the hub's repo.`);
  }
  return dir;
};

const hubConfig = (dir: string) => loadConfig<HubConfig>(join(dir, "factory.config.ts"));

/** The URL of the hub's router. The current directory may be a hub, an outpost or neither. See `operatorHub`. */
const routerUrl = async (flag?: string) =>
  operatorHub({
    flag,
    config: (await hubConfig(process.cwd())).router ?? (await outpostConfigIfAny()).hub,
    known: await knownHubs(),
  });

const quote = (arg: string) => `'${arg.replace(/'/g, `'\\''`)}'`;

/** The hub's directory, and the command that runs Notation there with `args`. */
const notationCommand = async (args: string) => {
  const dir = hubDir();
  const { loadEnv } = await hubConfig(dir);
  return [`${loadEnv ? `${loadEnv} ` : ""}notation ${args}`, dir] as const;
};

const notation = async (args: string) => shell(...(await notationCommand(args)));

/**
 * Deploys the hub. The deploy syncs each connection with the router, and has
 * the router deploy every repo again, without waiting for those deploys.
 * Each of `credentials` is passed to Notation as `--credential`.
 */
export const infraUp = async ({ dryRun, credentials = [] }: { dryRun: boolean; credentials?: string[] }) => {
  const flags = credentials.map((c) => ` --credential ${quote(c)}`).join("");
  await notation(`${dryRun ? "plan" : "deploy"}${flags}`);
  if (dryRun) return;
  console.log("\nThe hub is up. To serve a repo, run `factory repo install` in it.");
};

/**
 * Creates or upgrades the state store that `notation.config.ts` names.
 * `infraUp` creates a missing store, but never upgrades one, since other hubs
 * and Notation apps may use the same store.
 */
export const infraUpgradeState = () => notation("state deploy");

/**
 * Destroys the hub, once the person has seen what it deletes and typed yes.
 * `yes` skips the preview and the question, and `dryRun` stops after the
 * preview.
 */
export const infraDown = async ({ dryRun, yes }: { dryRun: boolean; yes: boolean }) => {
  if (dryRun || !yes) {
    if (!dryRun && !process.stdin.isTTY) {
      throw new Error("The terminal can't answer whether to destroy the hub. Pass --yes to destroy it without being asked, or --dry-run to see what that deletes.");
    }
    console.error("Reading what the hub has deployed…");
    const printed = await shellOutput(...(await notationCommand("plan --json")));
    const preview = downPreview(planNodes(printed), await outpostRepos());
    if (!preview) {
      console.log("None of the hub's resources exist, so there's nothing to delete.");
      return;
    }
    console.log(preview);
    if (dryRun) return;
    if (!(await confirm("\nDestroy the hub? Type yes to go on: "))) {
      console.log("Nothing was deleted.");
      return;
    }
  }
  // The person has already said yes to Factory's question, which also covers the outposts.
  await notation("destroy --yes");
};

/** The repos that the hub has outposts for, if `factory.config.ts` names its router and the person is signed in to it. */
const outpostRepos = async () => {
  const { router } = await hubConfig(process.cwd());
  if (!router) return undefined;
  try {
    const { repos } = await adminIfSignedIn<ReposResult>(router, "GET", "/admin/repos");
    return repos.map(({ repo }) => repo);
  } catch {
    // A hub that's half destroyed may not answer, and that must not stop the rest of it from being destroyed.
    return undefined;
  }
};

const confirm = async (question: string) => {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  // readline takes Ctrl+C from the process while it's open, and without this listener only pauses.
  prompt.on("SIGINT", () => process.exit(130));
  try {
    return (await prompt.question(question)).trim().toLowerCase() === "yes";
  } finally {
    prompt.close();
  }
};

const short = (ref?: string) => (ref ? ref.slice(0, 7) : undefined);

/**
 * Prints each repo's last deploy and its containers' builds, then the failed
 * deliveries. Each part lists only the repos where the person's roles let
 * them see it.
 */
export const infraStatus = async ({ hub }: { hub?: string } = {}) => {
  const router = await routerUrl(hub);
  const repos = await admin<ReposResult>(router, "GET", "/admin/repos");
  const deliveries = await admin<DeliveriesResult>(router, "GET", "/admin/deliveries");
  if (!repos.repos.length) console.log("The hub has deployed no repos that you can see.");
  for (const { repo, status, builds } of repos.repos) {
    const from = status.ref ? ` from ${short(status.ref)}` : "";
    console.log(`${repo}: ${status.state}${from} at ${status.at}`);
    if (status.error) console.log(`  ${status.error.split("\n").join("\n  ")}`);
    if (status.fix) console.log(`  Fix it on ${status.fix}`);
    for (const warning of status.warnings ?? []) console.log(`  Warning: ${warning}`);
    for (const [container, build] of Object.entries(builds)) {
      console.log(`  ${container}: build ${build.state} at ${short(build.ref)}${build.url ? ` ${build.url}` : ""}`);
    }
  }
  if (!deliveries.failed.length) {
    console.log("\nNo deliveries that you can see failed in the last 7 days.");
    return;
  }
  console.log("\nFailed deliveries:");
  for (const d of deliveries.failed) {
    console.log(`  ${d.connection}/${d.id}: ${d.event} on ${d.repo}, received ${new Date(d.received).toISOString()}`);
    for (const t of d.triggers) console.log(`    ${t.trigger}: ${t.error ?? "no reason given"}`);
  }
  console.log("\nRun `factory infra replay` to start them again, or `factory infra replay <delivery>` for one.");
};

/** Replays one failed delivery, named as `<connection>/<id>` like `factory infra status` lists it, or all of them. */
export const infraReplay = async ({ delivery, hub }: { delivery?: string; hub?: string }) => {
  const router = await routerUrl(hub);
  let body: { connection: string; id: string } | undefined;
  if (delivery) {
    const slash = delivery.lastIndexOf("/");
    if (slash <= 0) throw new Error(`${delivery} isn't a delivery. Name it as \`factory infra status\` lists it, such as github/gh/<id>.`);
    body = { connection: delivery.slice(0, slash), id: delivery.slice(slash + 1) };
  }
  const { replayed, skipped } = await admin<ReplayResult>(router, "POST", "/admin/replay", body ?? {});
  for (const d of replayed) console.log(`Replaying ${d.connection}/${d.id}.`);
  for (const d of skipped) console.log(`${d.connection}/${d.id} wasn't replayed. It is no longer a failed delivery, or no role lets you replay it.`);
  if (!replayed.length && !skipped.length) console.log("No deliveries that you may replay failed in the last 7 days.");
  if (skipped.length && delivery) process.exitCode = 1;
};

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { DeliveriesResult, ReplayResult, ReposResult } from "@notation/factory/router";
import { operatorHub } from "./hub.ts";
import { admin, knownHubs } from "./operator.ts";
import { outpostConfigIfAny } from "./repo.ts";
import { type HubConfig, loadConfig, shell } from "./shell.ts";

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

// The packages ship TypeScript, which Node won't strip from files under
// node_modules, so Notation runs on bun.
const notation = async (args: string) => {
  const dir = hubDir();
  const { loadEnv } = await hubConfig(dir);
  await shell(`${loadEnv ? `${loadEnv} ` : ""}bun x --bun notation ${args} --pretty`, dir);
};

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

export const infraDown = async () => {
  await notation("destroy");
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

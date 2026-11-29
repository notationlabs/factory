import { existsSync } from "node:fs";
import { join } from "node:path";
import type { DeliveriesResult, ReplayResult, ReposResult } from "@notation/factory/router";
import { admin, HubError } from "./operator.ts";
import { type HubConfig, loadConfig, shell } from "./shell.ts";

const hubDir = () => {
  const dir = process.cwd();
  if (!existsSync(join(dir, "factory.infra.ts"))) {
    throw new Error(`There's no factory.infra.ts in ${dir}. Run this in the hub's repo.`);
  }
  return dir;
};

const hubConfig = (dir: string) => loadConfig<HubConfig>(join(dir, "factory.config.ts"));

const NO_ROUTER = "Set router in factory.config.ts to the router's URL. `factory infra up` prints it when it creates the router.";

/** The URL of the hub's router, from `factory.config.ts`. */
const routerUrl = async () => {
  const { router } = await hubConfig(hubDir());
  if (!router) throw new Error(NO_ROUTER);
  return router;
};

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

/** The admin route's answer, or `undefined` if no role grants the person its permission. */
const ifAllowed = async <T>(call: Promise<T>) => {
  try {
    return await call;
  } catch (error) {
    if (error instanceof HubError && error.status === 403) return undefined;
    throw error;
  }
};

/**
 * Prints each repo's last deploy and its containers' builds, then the failed
 * deliveries. Each part lists only the repos where the person's roles let
 * them see it.
 */
export const infraStatus = async () => {
  const router = await routerUrl();
  const repos = await ifAllowed(admin<ReposResult>(router, "GET", "/admin/repos"));
  const deliveries = await ifAllowed(admin<DeliveriesResult>(router, "GET", "/admin/deliveries"));
  if (!repos && !deliveries) {
    throw new Error("No role on the hub lets you see its deploys or its deliveries. Ask its owner for a role with deploys:read or deliveries:read.");
  }
  if (!repos) console.log("No role lets you see the hub's deploys.");
  else if (!repos.repos.length) console.log("The hub has deployed no repos that you can see.");
  for (const { repo, status, builds } of repos?.repos ?? []) {
    const from = status.ref ? ` from ${short(status.ref)}` : "";
    console.log(`${repo}: ${status.state}${from} at ${status.at}`);
    if (status.error) console.log(`  ${status.error.split("\n").join("\n  ")}`);
    for (const [container, build] of Object.entries(builds)) {
      console.log(`  ${container}: build ${build.state} at ${short(build.ref)}${build.url ? ` ${build.url}` : ""}`);
    }
  }
  if (!deliveries) {
    console.log("\nNo role lets you see the hub's failed deliveries.");
    return;
  }
  if (!deliveries.failed.length) {
    console.log("\nNo deliveries failed in the last 7 days.");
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
export const infraReplay = async ({ delivery }: { delivery?: string }) => {
  const router = await routerUrl();
  let body: { connection: string; id: string } | undefined;
  if (delivery) {
    const slash = delivery.lastIndexOf("/");
    if (slash <= 0) throw new Error(`${delivery} isn't a delivery. Name it as \`factory infra status\` lists it, such as github/gh/<id>.`);
    body = { connection: delivery.slice(0, slash), id: delivery.slice(slash + 1) };
  }
  const { replayed, skipped } = await admin<ReplayResult>(router, "POST", "/admin/replay", body ?? {});
  for (const d of replayed) console.log(`Replaying ${d.connection}/${d.id}.`);
  for (const d of skipped) console.log(`${d.connection}/${d.id} is no longer a failed delivery, so it wasn't replayed.`);
  if (!replayed.length && !skipped.length) console.log("No deliveries failed in the last 7 days.");
  if (skipped.length && delivery) process.exitCode = 1;
};

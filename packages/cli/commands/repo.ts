import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import type { FactoryStatus, OutpostConfig } from "@notation/factory/router";
import { appGrants, appSlug, appVisibility } from "@notation/factory-github/app";
import { lackingApps } from "@notation/factory-github/needs";
import { collectResourceGraph } from "@notation/resource";
import { loadConfig, openBrowser, type OutpostCliConfig, output } from "./shell.ts";
import { commands, mark, out } from "./style.ts";

/** The repo's `owner/name`, from its `origin` remote on GitHub. */
const githubRepo = async (dir: string) => {
  const url = await output("git", ["remote", "get-url", "origin"], dir);
  const match = url.match(/github\.com[:/]([^/]+)\/(.+?)(?:\.git)?$/);
  if (!match) throw new Error(`The origin remote ${url} isn't on GitHub.`);
  return `${match[1]}/${match[2]}`;
};

/** The outpost config that `.factory/infra.ts` declares, and the names of the GitHub connections that it uses. */
const evaluate = async (infra: string) => {
  const graph = await collectResourceGraph(async () => {
    await import(pathToFileURL(infra).href);
  });
  const names = graph.resourceGroups
    .filter((group) => group.type === "github/ConnectionRef")
    .map((group) => (group.config as { name: string }).name);
  const store = graph.resources.find((resource) => resource.type === "factory/deployer/OutpostConfig");
  return { names, outpost: ((await store?.getParams()) ?? {}) as OutpostConfig };
};

/** Throws if an App, by its connection's name in `slugs`, lacks permissions or events that the outpost needs. */
const checkApps = async (outpost: OutpostConfig, slugs: Record<string, string>) => {
  const apps = await Promise.all(Object.entries(slugs).map(async ([name, slug]) => [name, await appGrants(slug)] as const));
  const lacking = Object.entries(lackingApps(outpost, Object.fromEntries(apps)));
  if (!lacking.length) return;
  const lines = lacking.map(([name, { permissions, events }]) =>
    [
      `The GitHub App ${slugs[name]} lacks what this outpost needs:`,
      ...(permissions.length ? [`  permissions: ${permissions.map(([permission, level]) => `${permission}: ${level}`).join(", ")}`] : []),
      ...(events.length ? [`  events: ${events.join(", ")}`] : []),
      ...(permissions.length ? [`Add the permissions to the github.Connection ${name} in the hub's factory.infra.ts.`] : []),
    ].join("\n"),
  );
  throw new Error(`${lines.join("\n\n")}\nRun \`factory infra up\` in the hub's repo, which opens the App's settings page. Then run this again.`);
};

export const gh = async <T>(path: string) =>
  JSON.parse(await output("gh", ["api", path])) as T;

/** The outpost's directory: this one if it has `.factory/infra.ts`, otherwise the root of its git repo. */
export const outpostDir = async () => {
  if (existsSync(join(process.cwd(), ".factory", "infra.ts"))) {
    return process.cwd();
  }
  const root = await output("git", ["rev-parse", "--show-toplevel"]);
  if (!existsSync(join(root, ".factory", "infra.ts"))) {
    throw new Error(`There's no .factory/infra.ts here or in ${root}.`);
  }
  return root;
};

/** The outpost's `.factory/config.ts`. */
export const outpostConfig = (dir: string) => loadConfig<OutpostCliConfig>(join(dir, ".factory", "config.ts"));

/** `.factory/config.ts`, or no config outside an outpost or when it can't be read. */
export const outpostConfigIfAny = async (): Promise<OutpostCliConfig> => {
  try {
    return await outpostConfig(await outpostDir());
  } catch {
    return {};
  }
};

/**
 * The outpost's repo: `given`, then `repo` in `.factory/config.ts`, then the
 * `origin` remote. The remote only names the outpost's repo when the outpost
 * is at the root of the git repo.
 */
export const outpostRepo = async (dir: string, given?: string) => {
  const repo = given ?? (await outpostConfig(dir)).repo;
  if (repo) return repo;
  const root = await output("git", ["rev-parse", "--show-toplevel"], dir);
  if (realpathSync(root) !== realpathSync(dir)) {
    throw new Error(
      `${dir} isn't the root of its git repo, so its origin remote may be another repo's. Pass --repo <owner/name>, or set repo in .factory/config.ts.`,
    );
  }
  return githubRepo(dir);
};

/** The repo's `FACTORY_STATUS`, if the hub has written it. */
const readStatus = async (repo: string): Promise<FactoryStatus | undefined> => {
  try {
    return JSON.parse(await output("gh", ["variable", "get", "FACTORY_STATUS", "--repo", repo]));
  } catch {
    return undefined;
  }
};

/** Prints the status, and sets a failed exit code if the deploy failed. */
const report = (repo: string, status: FactoryStatus) => {
  const from = status.ref ? ` from ${status.ref.slice(0, 7)}` : "";
  for (const warning of status.warnings ?? []) console.log(`${mark(out, "warning")}${out("yellow", "Warning:")} ${warning}`);
  if (status.state === "deployed") {
    console.log(`${mark(out, "done")}${out("bold", repo)}'s outpost is deployed${from}.`);
    return;
  }
  console.log(`${mark(out, "failed")}${out("bold", repo)}'s outpost failed to deploy${from}:\n${status.error ?? "no reason given"}`);
  if (status.fix) console.log(`Fix it on ${out("cyan", status.fix)}`);
  process.exitCode = 1;
};

const POLL_MS = 3000;
const WAIT_MS = 120_000;

/** How long `factory repo install` waits for a person to fix a failed deploy on a web page. */
const FIX_WAIT_MS = 15 * 60 * 1000;

/** Waits up to `ms` for a status written after `since`. */
const waitForStatus = async (repo: string, since: Date, ms = WAIT_MS) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const status = await readStatus(repo);
    if (status && new Date(status.at) > since) return status;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  return undefined;
};

/**
 * Reports the outcome of a deploy. If the deploy failed for a reason that a
 * person can fix on a web page, it opens the page, and waits for the hub to
 * deploy again, which it does once the fix is made.
 */
const settle = async (repo: string, first: FactoryStatus) => {
  let status = first;
  let opened: string | undefined;
  const deadline = Date.now() + FIX_WAIT_MS;
  while (status.state === "failed" && status.fix) {
    if (status.fix !== opened) {
      opened = status.fix;
      console.log(`${mark(out, "failed")}${out("bold", repo)}'s outpost failed to deploy:\n${status.error}\nFix it on this page, and the hub deploys again:\n  ${out("cyan", opened)}\n`);
      openBrowser(opened);
    }
    const next = await waitForStatus(repo, new Date(status.at), deadline - Date.now());
    if (!next) break;
    status = next;
  }
  report(repo, status);
};

/** The outpost config, and the slug of the hub's GitHub App for each connection that it uses, by the connection's name. */
export const connectedApps = async (dir: string) => {
  const { names, outpost } = await evaluate(join(dir, ".factory", "infra.ts"));
  const { githubApps = {} } = await outpostConfig(dir);
  const missing = names.filter((name) => githubApps[name] === undefined);
  if (missing.length > 0) {
    throw new Error(
      `Set githubApps in .factory/config.ts to the ID of the hub's GitHub App for each connection, such as githubApps: { ${missing.map((name) => `${name}: 123456`).join(", ")} }. The App's ID is on its settings page, and \`factory infra up\` prints it when it creates the App.`,
    );
  }
  const slugs: Record<string, string> = Object.fromEntries(await Promise.all(names.map(async (name) => [name, await appSlug(String(githubApps[name]))] as const)));
  return { outpost, slugs };
};

/** Prints the outpost's `FACTORY_STATUS`. */
export const repoStatus = async ({ repo: given }: { repo?: string }) => {
  const repo = await outpostRepo(await outpostDir(), given);
  const status = await readStatus(repo);
  if (!status) {
    console.log(commands(out, `The hub hasn't deployed ${out("bold", repo)}. Run \`factory repo install\` in it.`));
    return;
  }
  report(repo, status);
};

/**
 * Installs the outpost's repo on the hub:
 * 1. Checks that each connection's App has the permissions and events that
 *    the outpost needs.
 * 2. Opens GitHub's page to install each App on the repo.
 * 3. Waits for the hub to deploy the repo's outpost, which GitHub's install
 *    event starts, and prints the outcome with `settle`.
 */
export const repoInstall = async ({ repo: given }: { repo?: string }) => {
  const dir = await outpostDir();
  const repo = await outpostRepo(dir, given);
  const since = new Date();
  const { slugs, outpost } = await connectedApps(dir);
  const names = Object.keys(slugs);
  if (names.length === 0) {
    console.log(".factory/infra.ts uses no GitHub connection, so there's nothing to install.");
    return;
  }
  await checkApps(outpost, slugs);
  const { id: repoId, owner } = await gh<{ id: number; owner: { id: number; login: string } }>(`repos/${repo}`);

  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  // readline takes Ctrl+C from the process while it's open, and without this listener only pauses.
  prompt.on("SIGINT", () => process.exit(130));
  try {
    for (const name of names) {
      const slug = slugs[name]!;
      const app = await appVisibility(slug);
      if (!app.public && app.owner.toLowerCase() !== owner.login.toLowerCase()) {
        throw new Error(
          `The GitHub App ${slug} is private to ${app.owner}, so it can't be installed on ${repo}. Move the repo to ${app.owner}, or make the App public under Advanced on its settings page.`,
        );
      }
      const url = `https://github.com/apps/${slug}/installations/new/permissions?suggested_target_id=${owner.id}&repository_ids[]=${repoId}`;
      console.log(`Install the GitHub App ${out("bold", slug)} on ${out("bold", repo)}:\n  ${out("cyan", url)}`);
      openBrowser(url);
      await prompt.question(`${mark(out, "question")}Press Enter when it's installed. `);
    }
  } finally {
    prompt.close();
  }
  console.log(`\n${out("dim", `Waiting for the hub to deploy ${repo}…`)}`);
  const status = await waitForStatus(repo, since);
  if (status) return settle(repo, status);
  console.log(
    mark(out, "warning") + commands(out, `The hub hasn't deployed ${out("bold", repo)} yet. GitHub only tells the hub about a new install. If the App was already installed on ${repo}, push to .factory/ on the default branch to deploy it, then run \`factory repo status\`.`),
  );
};

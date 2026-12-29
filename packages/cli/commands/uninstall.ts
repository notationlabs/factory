import type { ServesResult } from "@notation/factory/router";
import { hubFor } from "./container.ts";
import { adminIfSignedIn, HubError } from "./operator.ts";
import { connectedApps, gh, outpostConfig, outpostDir, outpostRepo } from "./repo.ts";
import { openBrowser, output } from "./shell.ts";
import { mark, out } from "./style.ts";

const POLL_MS = 3000;

/** How long `factory repo uninstall` waits for a person to remove the App, and for the hub to hear of it. */
const WAIT_MS = 15 * 60 * 1000;

/**
 * The page where the App `slug`, which is installed for `owner`, can be
 * removed from a repo. Only an org's owners can look up the page. Anyone else
 * gets the page that lists the accounts to configure the App for.
 */
export const installationPage = async (
  slug: string,
  owner: { login: string; type: string },
  get: <T>(path: string) => Promise<T> = gh,
): Promise<string> => {
  const fallback = `https://github.com/apps/${slug}/installations/new`;
  if (owner.type !== "Organization") return fallback;
  try {
    const { installations } = await get<{ installations: { app_slug: string; html_url: string }[] }>(`orgs/${owner.login}/installations?per_page=100`);
    return installations.find((installation) => installation.app_slug === slug)?.html_url ?? fallback;
  } catch {
    return fallback;
  }
};

/**
 * Asks the hub until it no longer serves the repo. Resolves to false after
 * `wait` milliseconds. The hub can't check the person's role while the App is
 * gone and the outpost isn't, so it answers 502 for a moment.
 */
export const waitUntilDropped = async (ask: () => Promise<ServesResult>, { poll = POLL_MS, wait = WAIT_MS } = {}): Promise<boolean> => {
  for (const deadline = Date.now() + wait; Date.now() < deadline; ) {
    try {
      if (!(await ask()).serves) return true;
    } catch (error) {
      if (error instanceof HubError && error.status < 500) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, poll));
  }
  return false;
};

/**
 * Removes the outpost's repo from the hub:
 * 1. Finds the hub that serves the repo.
 * 2. Opens the page where each of the hub's Apps is removed from the repo,
 *    which GitHub lets only a person do.
 * 3. Waits for the hub to delete the outpost, which GitHub's event starts.
 * 4. Deletes the repo's `FACTORY_STATUS`, which the hub can't write any more.
 */
export const repoUninstall = async ({ repo: given, hub: flag }: { repo?: string; hub?: string }) => {
  const dir = await outpostDir();
  const repo = await outpostRepo(dir, given);
  const { slugs } = await connectedApps(dir);
  if (!Object.keys(slugs).length) {
    console.log(".factory/infra.ts uses no GitHub connection, so there's nothing to uninstall.");
    return;
  }
  const { hub } = await hubFor(repo, flag, await outpostConfig(dir));
  const { owner } = await gh<{ owner: { login: string; type: string } }>(`repos/${repo}`);

  console.log(`${mark(out, "warning")}The hub at ${out("cyan", hub)} deletes ${out("bold", repo)}'s outpost, its containers and the work in them that isn't pushed, once its GitHub App is removed from the repo.\n`);
  for (const slug of new Set(Object.values(slugs))) {
    const page = await installationPage(slug, owner);
    console.log(`Remove ${out("bold", repo)} from the repositories of the GitHub App ${out("bold", slug)}, or uninstall the App from ${owner.login} if no other repo uses it:\n  ${out("cyan", page)}`);
    openBrowser(page);
  }

  console.log(`\n${out("dim", "Waiting for the hub to delete the outpost…")}`);
  const path = `/admin/serves?repo=${encodeURIComponent(repo)}`;
  if (!(await waitUntilDropped(() => adminIfSignedIn<ServesResult>(hub, "GET", path)))) {
    throw new Error(`The hub still serves ${repo}. Once its GitHub App is removed from the repo, run this again to check.`);
  }
  // The variable doesn't exist if the hub never deployed the repo.
  await output("gh", ["variable", "delete", "FACTORY_STATUS", "--repo", repo]).catch(() => {});
  console.log(`${mark(out, "done")}The hub no longer serves ${out("bold", repo)}. You can delete .factory/ from it.`);
};

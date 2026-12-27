import type { OutpostConfig } from "@notation/factory/router";
import { type GithubEvent, highestPermissions, type Permissions, union } from "./permissions.ts";

/** What an App must have. */
export type AppNeeds = { events: GithubEvent[]; permissions: Permissions };

/** What the hub needs of its code host's App to deploy an outpost and show the outcome on the repo. */
const DEPLOY_NEEDS: AppNeeds = {
  events: ["push"],
  permissions: { contents: "read", actions_variables: "write", checks: "write" },
};

const authors = (match: unknown) => {
  const from = (match as { from?: unknown } | undefined)?.from;
  return (Array.isArray(from) ? from : [from]) as ({ kind?: string } | undefined)[];
};

/**
 * What the outpost needs of the App of each of `connections`, by name, and
 * of its hub's code host, which is one of those Apps. A connection's App
 * delivers its triggers' events and replies to them. The code host's App
 * deploys the outpost and mints its policies' tokens.
 */
export const outpostNeeds = (outpost: OutpostConfig, connections: string[]) => {
  const needs: Record<string, AppNeeds> = {};
  for (const name of connections) {
    const jobs = Object.values(outpost.jobs ?? {});
    const events = jobs.flatMap(({ pause, resume }) => [pause, resume].filter((event) => event !== undefined));
    const triggers = [...Object.values(outpost.triggers ?? {}), ...jobs, ...events].filter((trigger) => {
      const channel = outpost.channels?.[trigger.channel];
      return channel?.provider === "github" && channel.connection === name;
    });
    const teams = triggers.some((trigger) => authors(trigger.match).some((set) => set?.kind === "team"));
    needs[name] = {
      events: [...new Set(triggers.map((trigger) => trigger.event as GithubEvent))],
      permissions: { ...(jobs.some((job) => (triggers as unknown[]).includes(job)) && { contents: "write", pull_requests: "write" }), ...(triggers.length && { issues: "write" }), ...(teams && { members: "read" }) },
    };
  }
  const policies = Object.values(outpost.policies ?? {}).filter((policy) => policy.provider === "github");
  const codeHost: AppNeeds = {
    events: DEPLOY_NEEDS.events,
    permissions: highestPermissions([DEPLOY_NEEDS.permissions, ...policies.map((policy) => policy.permissions as Permissions)]),
  };
  return { connections: needs, codeHost };
};

/** What an App has, as GitHub's API returns it. */
export type AppGrants = { permissions: Record<string, string>; events: string[] };

/** What an App lacks: each permission with the level it needs, and the events. */
export type AppLacks = { permissions: [string, string][]; events: string[] };

/** What `app` lacks of `needs`. Write includes read. */
export const lacks = (app: AppGrants, needs: Partial<AppNeeds>): AppLacks => ({
  permissions: Object.entries(needs.permissions ?? {}).filter(
    ([name, level]) => app.permissions[name] !== "write" && app.permissions[name] !== level,
  ),
  events: (needs.events ?? []).filter((event) => !app.events.includes(event)),
});

const size = ({ permissions, events }: AppLacks) => permissions.length + events.length;

/**
 * What each App of `apps`, by its connection's name, lacks for the outpost.
 * It leaves out the Apps that lack nothing. An outpost doesn't know which of
 * its connections is the code host's, so if no App has what the code host
 * needs, that counts against the App that lacks the least of it.
 */
export const lackingApps = (outpost: OutpostConfig, apps: Record<string, AppGrants>): Record<string, AppLacks> => {
  const names = Object.keys(apps);
  const needs = outpostNeeds(outpost, names);
  const [closest] = [...names].sort((a, b) => size(lacks(apps[a]!, needs.codeHost)) - size(lacks(apps[b]!, needs.codeHost)));
  const found = names.map((name) => {
    const all = [needs.connections[name]!, ...(name === closest ? [needs.codeHost] : [])];
    return [
      name,
      lacks(apps[name]!, { events: union(all.map((n) => n.events)), permissions: highestPermissions(all.map((n) => n.permissions)) }),
    ] as const;
  });
  return Object.fromEntries(found.filter(([, lacking]) => size(lacking) > 0));
};

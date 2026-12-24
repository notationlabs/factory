import type { ServesResult } from "@notation/factory/router";

export type HubSources = {
  /** The `--hub` flag. */
  flag?: string;
  /** `hub` in `.factory/config.ts`. */
  config?: string;
  /** The origins of the hubs with a cached session. */
  signedIn: string[];
  /** Asks a named hub whether it serves the repo, signing in if needed. */
  ask: (hub: string) => Promise<ServesResult>;
  /** Asks a hub with a cached session, without signing in. */
  askSignedIn: (hub: string) => Promise<ServesResult>;
};

export type FoundHub = { hub: string; containers: string[] };

const origin = (url: string) => {
  try {
    return new URL(url).origin;
  } catch {
    throw new Error(`${url} isn't a hub's URL. It is the router's URL, such as https://acme--prod--router.example.workers.dev.`);
  }
};

const signInHint = "Sign in to its hub with `factory infra sign-in <url>`, or pass --hub <url>.";

/**
 * The hub that serves `repo`, and the outpost's containers. It is `--hub`,
 * then `hub` in `.factory/config.ts`, then the one hub with a cached session
 * that says it serves the repo. A named hub that doesn't serve the repo is an
 * error, rather than a reason to look further.
 */
export const findHub = async (repo: string, sources: HubSources): Promise<FoundHub> => {
  const named = sources.flag ?? sources.config;
  if (named) {
    const hub = origin(named);
    const { serves, containers } = await sources.ask(hub);
    if (!serves) throw new Error(`The hub at ${hub} doesn't serve ${repo}.`);
    return { hub, containers };
  }
  if (!sources.signedIn.length) throw new Error(`You aren't signed in to any hub. ${signInHint}`);
  // A hub that can't be reached, or that refuses the session, doesn't serve the repo as far as the CLI can tell.
  const answers = await Promise.all(sources.signedIn.map((hub) => sources.askSignedIn(hub).then((result) => ({ hub, result }), () => undefined)));
  const serving = answers.filter((a) => a?.result.serves).map((a) => ({ hub: a!.hub, containers: a!.result.containers }));
  if (serving.length === 1) return serving[0]!;
  if (!serving.length) throw new Error(`No hub that you're signed in to serves ${repo}. ${signInHint}`);
  throw new Error(`More than one hub serves ${repo}: ${serving.map((s) => s.hub).join(", ")}. Pass --hub <url>, or set hub in .factory/config.ts.`);
};

/**
 * The hub that an operator command calls, from any directory. It is `--hub`,
 * then the hub that a config file in the current directory names, then the
 * one hub that the person has signed in to, as `known` lists them. Throws if
 * they have signed in to several, so that a command never picks one of them.
 */
export const operatorHub = ({ flag, config, known }: { flag?: string; config?: string; known: string[] }) => {
  const named = flag ?? config;
  if (named) return origin(named);
  if (known.length === 1) return known[0]!;
  if (!known.length) throw new Error(`You haven't signed in to any hub. ${signInHint}`);
  throw new Error(`You have signed in to more than one hub: ${known.join(", ")}. Pass --hub <url>.`);
};

/**
 * The hub of a session URL, if the person chose it: it is `--hub`, `hub` in
 * `.factory/config.ts`, or a hub that they signed in to before, as `known`
 * lists them. The CLI runs the commands that a hub answers with, and signs
 * in to it, so a URL alone, such as one pasted from an issue, can't pick a
 * hub. Throws for another hub.
 */
export const chosenHub = (hub: string, chosen: { flag?: string; config?: string; known: string[] }) => {
  const named = [chosen.flag, chosen.config].flatMap((url) => (url ? [origin(url)] : []));
  if (named.includes(hub) || chosen.known.includes(hub)) return hub;
  throw new Error(
    `The session URL names the hub ${hub}, which you haven't signed in to. The CLI runs commands that the hub sends, so it only uses a hub that you chose. If you trust ${hub}, run \`factory infra sign-in ${hub}\` and try again.`,
  );
};

/** A session's ID, and its hub if `arg` is a session URL such as `https://<router>/s/k7m2q9`. */
export const parseSession = (arg: string): { id: string; hub?: string } => {
  if (arg.includes("://")) {
    let url: URL;
    try {
      url = new URL(arg);
    } catch {
      throw new Error(`${arg} isn't a session URL.`);
    }
    const match = /^\/s\/([0-9a-z]+)\/?$/i.exec(url.pathname);
    if (!match) throw new Error(`${arg} isn't a session URL, such as https://<router>/s/k7m2q9.`);
    return { id: match[1]!.toLowerCase(), hub: url.origin };
  }
  if (!/^[0-9a-z]+$/i.test(arg)) throw new Error(`${arg} isn't a session ID, such as k7m2q9, or a session URL.`);
  return { id: arg.toLowerCase() };
};

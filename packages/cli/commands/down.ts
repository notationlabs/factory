/** What `notation plan --json` prints, as far as `factory infra down` reads it. */
export type HubPlan = { nodes: { id: string; type: string; decision: string }[] };

/** The resources that `notation destroy` leaves in place, by type, and what to do about each. */
const KEPT: Record<string, string> = {
  "github/apps/App": "GitHub has no API that deletes an App, so its settings page opens for you to delete it. Or keep it, and set `app` on another hub's github.Connection.",
  "cloudflare/builds/BuildsToken": "Cloudflare doesn't let Factory delete your token, so your API tokens page opens for you to delete it.",
  "cloudflare/secrets-store/SecretsStore": "Every hub on the Cloudflare account shares it. Only this hub's secrets are deleted.",
};

/**
 * The preview that `factory infra down` prints, or undefined if none of the
 * hub's resources exist. `repos` are the repos with an outpost that the
 * person may see, when the hub could be asked for them.
 */
export const downPreview = ({ nodes }: HubPlan, repos?: string[]): string | undefined => {
  // Deploy would create the resources that don't exist, so the others are the ones that destroy finds.
  const existing = nodes.filter(({ decision }) => decision !== "create" && decision !== "drift-recreate");
  if (!existing.length) return undefined;
  const line = ({ type, id }: { type: string; id: string }) => `  ${type}  ${id}`;
  const deleted = existing.filter(({ type }) => !(type in KEPT));
  const kept = existing.filter(({ type }) => type in KEPT);
  return [
    "This deletes the hub's resources:",
    ...deleted.map(line),
    "",
    "It also deletes the Workers and containers of every outpost, with the work in them that isn't pushed.",
    ...(repos?.length ? ["The outposts that you have access to are in:", ...repos.map((repo) => `  ${repo}`)] : []),
    ...(kept.length ? ["", "It doesn't delete:", ...kept.map((node) => `${line(node)}\n    ${KEPT[node.type]}`)] : []),
  ].join("\n");
};

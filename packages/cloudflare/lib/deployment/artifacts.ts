import { CloudflareApiError, cloudflare, cloudflareOrNone } from "./cloudflare-api.ts";

const namespacePath = (accountId: string, namespace: string) =>
  `/accounts/${accountId}/artifacts/namespaces/${encodeURIComponent(namespace)}`;

export type Repo = { id: string; name: string; remote: string; description?: string };

export const createNamespace = (token: string, accountId: string, namespace: string) =>
  cloudflare(token, "POST", `/accounts/${accountId}/artifacts/namespaces`, { namespace });

export const getNamespace = (token: string, accountId: string, namespace: string) =>
  cloudflareOrNone(token, "GET", namespacePath(accountId, namespace));

/** A live hub must keep its store and credentials while the namespace contains any repos. */
const emptyNamespace = async (token: string, accountId: string, namespace: string) => {
  const path = namespacePath(accountId, namespace);
  const repos = await cloudflareOrNone<Repo[]>(token, "GET", `${path}/repos?limit=1`);
  if (repos === undefined && await getNamespace(token, accountId, namespace) === undefined) return;
  if (!Array.isArray(repos)) throw new Error(`Invalid Artifacts repo list for ${namespace}.`);
  if (repos.length) throw new CloudflareApiError(409, `The Artifacts namespace ${namespace} still contains repositories.`);
  return path;
};

// Artifacts deletes repos asynchronously. Keep the hub's signed request short.
const afterRepoDeletion = async (attempts: number, action: () => Promise<unknown>) => {
  for (let attempt = 1; ; attempt++) {
    try {
      await action();
      return;
    } catch (error) {
      if (!(error instanceof CloudflareApiError) || error.status !== 409 || attempt === attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
};

export const checkEmptyNamespace = (token: string, accountId: string, namespace: string) =>
  afterRepoDeletion(5, () => emptyNamespace(token, accountId, namespace));

export const deleteNamespace = (token: string, accountId: string, namespace: string) =>
  afterRepoDeletion(30, async () => {
    const path = await emptyNamespace(token, accountId, namespace);
    if (path) await cloudflareOrNone(token, "DELETE", path);
  });

export const getRepo = (token: string, accountId: string, namespace: string, name: string) =>
  cloudflareOrNone<Repo>(token, "GET", `${namespacePath(accountId, namespace)}/repos/${encodeURIComponent(name)}`);

export const createRepo = (token: string, accountId: string, namespace: string, name: string, description: string) =>
  cloudflare<Repo>(token, "POST", `${namespacePath(accountId, namespace)}/repos`, { name, description, default_branch: "main" });

export const deleteRepo = async (token: string, accountId: string, namespace: string, name: string) => {
  await cloudflareOrNone(token, "DELETE", `${namespacePath(accountId, namespace)}/repos/${encodeURIComponent(name)}`);
  // Keep the ID in Notation until the name is free. Never repeat DELETE against a replacement.
  await afterRepoDeletion(5, async () => {
    if (await getRepo(token, accountId, namespace, name)) throw new CloudflareApiError(409, `Waiting for deletion of ${name}.`);
  });
};

/** A write token for the repo `name`, which lasts `ttl` seconds. */
export const repoToken = async (token: string, accountId: string, namespace: string, name: string, ttl = 600) =>
  (
    await cloudflare<{ plaintext: string }>(token, "POST", `${namespacePath(accountId, namespace)}/tokens`, {
      repo: name,
      scope: "write",
      ttl,
    })
  ).plaintext;

import { CloudflareApiError, cloudflare, cloudflareOrNone } from "./cloudflare-api.ts";

const namespacePath = (accountId: string, namespace: string) =>
  `/accounts/${accountId}/artifacts/namespaces/${encodeURIComponent(namespace)}`;

export type Repo = { id: string; name: string; remote: string };

export const createNamespace = (token: string, accountId: string, namespace: string) =>
  cloudflare(token, "POST", `/accounts/${accountId}/artifacts/namespaces`, { namespace });

export const getNamespace = (token: string, accountId: string, namespace: string) =>
  cloudflareOrNone(token, "GET", namespacePath(accountId, namespace));

/** Artifacts deletes repos asynchronously. Only the repo resource can authorize a repo deletion. */
export const deleteNamespace = async (token: string, accountId: string, namespace: string) => {
  for (let attempt = 1; ; attempt++) {
    try {
      await cloudflareOrNone(token, "DELETE", namespacePath(accountId, namespace));
      return;
    } catch (error) {
      if (!(error instanceof CloudflareApiError) || error.status !== 409 || attempt === 30) throw error;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
};

export const getRepo = (token: string, accountId: string, namespace: string, name: string) =>
  cloudflareOrNone<Repo>(token, "GET", `${namespacePath(accountId, namespace)}/repos/${encodeURIComponent(name)}`);

export const createRepo = (token: string, accountId: string, namespace: string, name: string) =>
  cloudflare<Repo>(token, "POST", `${namespacePath(accountId, namespace)}/repos`, { name, default_branch: "main" });

export const deleteRepo = (token: string, accountId: string, namespace: string, name: string) =>
  cloudflareOrNone(token, "DELETE", `${namespacePath(accountId, namespace)}/repos/${encodeURIComponent(name)}`);

/** A write token for the repo `name`, which lasts `ttl` seconds. */
export const repoToken = async (token: string, accountId: string, namespace: string, name: string, ttl = 600) =>
  (
    await cloudflare<{ plaintext: string }>(token, "POST", `${namespacePath(accountId, namespace)}/tokens`, {
      repo: name,
      scope: "write",
      ttl,
    })
  ).plaintext;

import { cloudflare } from "./cloudflare-api.ts";
import { getApplication, imageRepository } from "./outpost-workers.ts";

const REGISTRY = "registry.cloudflare.com";

const MANIFEST_TYPES = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

/** How long the login for an image is valid. A Sprite pulls its image only when it's created. */
const PULL_MINUTES = 15;

/** The image that the container of the outpost Worker `worker` runs, and a login that can pull it, as base64 of `user:password`. */
export const pullImage = async (token: string, accountId: string, worker: string) => {
  const image = (await getApplication(token, accountId, worker))?.configuration?.image;
  if (!image) throw new Error(`The container of ${worker} has no image yet.`);
  const { password } = await cloudflare<{ password: string }>(
    token,
    "POST",
    `/accounts/${accountId}/containers/registries/${REGISTRY}/credentials`,
    { expiration_minutes: PULL_MINUTES, permissions: ["pull"] },
  );
  return { image, imageAuth: btoa(`v1:${password}`) };
};

type Manifest = { config?: { digest: string }; manifests?: { digest: string }[] };

/** How many of an outpost Worker's newest images stay, so that the Worker can be rolled back to them. */
export const KEEP_IMAGES = 3;

/**
 * Deletes the images of the outpost Worker `worker` from Cloudflare's
 * registry, apart from its `KEEP_IMAGES` newest and the one that its
 * container runs. Each build pushes an image, Cloudflare never deletes one,
 * and pushes fail once the account's images reach its storage limit.
 * Resolves to the tags that it deleted.
 */
export const deleteOldImages = async (token: string, accountId: string, worker: string): Promise<string[]> => {
  const { password } = await cloudflare<{ password: string }>(
    token,
    "POST",
    `/accounts/${accountId}/containers/registries/${REGISTRY}/credentials`,
    { expiration_minutes: 15, permissions: ["pull", "push"] },
  );
  const authorization = `Basic ${btoa(`v1:${password}`)}`;
  const repository = `${accountId}/${imageRepository(worker)}`;
  const registry = async (method: string, path: string) => {
    const response = await fetch(`https://${REGISTRY}/v2/${path}`, { method, headers: { authorization, accept: MANIFEST_TYPES } });
    if (!response.ok) throw new Error(`${method} ${path} failed with status ${response.status}: ${(await response.text()).slice(0, 200)}`);
    // A response that isn't read keeps its connection open, and a Worker may have only six.
    if (method !== "GET") await response.body?.cancel();
    return response;
  };

  const { tags } = (await (await registry("GET", `${repository}/tags/list`)).json()) as { tags: string[] | null };
  if (!tags || tags.length <= KEEP_IMAGES) return [];
  const images = await Promise.all(
    tags.map(async (tag) => {
      const response = await registry("GET", `${repository}/manifests/${tag}`);
      const digest = response.headers.get("docker-content-digest");
      let manifest = (await response.json()) as Manifest;
      if (manifest.manifests) {
        manifest = (await (await registry("GET", `${repository}/manifests/${manifest.manifests[0]!.digest}`)).json()) as Manifest;
      }
      const { created } = (await (await registry("GET", `${repository}/blobs/${manifest.config!.digest}`)).json()) as { created?: string };
      const at = Date.parse(created ?? "");
      if (!digest || Number.isNaN(at)) throw new Error(`The image ${repository}:${tag} has no digest or creation date.`);
      return { tag, digest, at };
    }),
  );
  images.sort((a, b) => b.at - a.at);
  const kept = new Set(images.slice(0, KEEP_IMAGES).map(({ digest }) => digest));

  // Failed deploys can push images that are newer than the one that runs, so
  // it may not be among the newest.
  const running = (await getApplication(token, accountId, worker))?.configuration?.image;
  if (running) {
    const image = images.find(({ tag, digest }) => running.endsWith(`@${digest}`) || running.endsWith(`:${tag}`));
    if (!image) throw new Error(`The container runs ${running}, which isn't in the registry's list, so no image was deleted.`);
    kept.add(image.digest);
  }

  // Tags of the same image share its digest, so a kept image keeps all of its tags.
  const old = images.filter(({ digest }) => !kept.has(digest));
  for (const { tag } of old) await registry("DELETE", `${repository}/manifests/${tag}`);
  // The images' layers take up space until the registry collects them.
  if (old.length) await registry("PUT", "gc/layers");
  return old.map(({ tag }) => tag);
};

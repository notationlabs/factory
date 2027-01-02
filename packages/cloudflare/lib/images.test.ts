import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { deleteOldImages, pullImage } from "./images.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** A registry whose images are named by the day that they were built, and a container that runs `running`. */
const registry = (tags: string[], running?: string, digests: Record<string, string> = {}) => {
  const digest = (tag: string) => digests[tag] ?? `sha256:${tag}`;
  const writes: string[] = [];
  globalThis.fetch = async (input, init) => {
    const { host, pathname } = new URL(String(input));
    const method = init?.method ?? "GET";
    if (host === "api.cloudflare.com") {
      if (pathname.endsWith("/credentials")) return Response.json({ success: true, result: { password: "secret" } });
      const result = [
        { id: "1", name: "hub-outpost-other", configuration: { image: "registry.cloudflare.com/acct/hub-outpost-other@sha256:x" } },
        ...(running ? [{ id: "2", name: "hub-outpost-1", configuration: { image: `registry.cloudflare.com/acct/hub-outpost-1@${running}` } }] : []),
      ];
      return Response.json({ success: true, result });
    }
    assert.equal(new Headers(init?.headers).get("authorization"), `Basic ${btoa("v1:secret")}`);
    const path = pathname.replace("/v2/", "");
    if (method !== "GET") {
      writes.push(`${method} ${path}`);
      return new Response(null, { status: 202 });
    }
    const [, tag] = /^acct\/hub-outpost-1\/(?:tags|manifests|blobs)\/(.+)$/.exec(path)!;
    if (tag === "list") return Response.json({ tags });
    if (path.includes("/blobs/")) return Response.json({ created: `2026-12-${tag}T00:00:00Z` });
    return Response.json({ config: { digest: tag } }, { headers: { "docker-content-digest": digest(tag!) } });
  };
  return writes;
};

const deleted = (tag: string) => `DELETE acct/hub-outpost-1/manifests/${tag}`;

test("the newest images and the one that runs stay, and the others are deleted", async () => {
  const writes = registry(["03", "01", "06", "02", "05", "04"], "sha256:02");
  assert.deepEqual(await deleteOldImages("token", "acct", "hub--outpost-1"), ["03", "01"]);
  assert.deepEqual(writes, [deleted("03"), deleted("01"), "PUT gc/layers"]);
});

test("an old tag of an image that stays isn't deleted", async () => {
  const writes = registry(["01", "02", "03", "04", "05"], "sha256:05", { "01": "sha256:05" });
  assert.deepEqual(await deleteOldImages("token", "acct", "hub--outpost-1"), ["02"]);
  assert.deepEqual(writes, [deleted("02"), "PUT gc/layers"]);
});

test("no image is deleted if the one that runs can't be found, or there are few", async () => {
  let writes = registry(["01", "02", "03", "04"], "sha256:unknown");
  await assert.rejects(deleteOldImages("token", "acct", "hub--outpost-1"), /no image was deleted/);
  assert.deepEqual(writes, []);
  writes = registry(["01", "02", "03"], "sha256:01");
  assert.deepEqual(await deleteOldImages("token", "acct", "hub--outpost-1"), []);
  assert.deepEqual(writes, []);
});

test("a Sprite gets the image that the container runs, with a login for it", async () => {
  registry([], "sha256:02");
  assert.deepEqual(await pullImage("token", "acct", "hub--outpost-1"), {
    image: "registry.cloudflare.com/acct/hub-outpost-1@sha256:02",
    imageAuth: btoa("v1:secret"),
  });
  registry([]);
  await assert.rejects(pullImage("token", "acct", "hub--outpost-1"), /has no image yet/);
});

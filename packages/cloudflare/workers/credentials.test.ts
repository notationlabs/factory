import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256 } from "../lib/sha256.ts";
import { containerCredentials, type CredentialRequest, updateCredential } from "./credentials.ts";

const store = () => {
  const records = new Map();
  return {
    get: async (key: string) => structuredClone(records.get(key)),
    put: async (key: string, value: unknown) => { records.set(key, structuredClone(value)); },
  };
};

const request = async (seed: string, lease: string): Promise<CredentialRequest> => ({
  name: "AUTH", version: await sha256(seed), lease, action: "acquire",
});

test("another container waits for the login and receives the latest refresh", async () => {
  const storage = store();
  const a = await request("seed", "a");
  const b = await request("seed", "b");
  const send = (req: CredentialRequest, now: number) => updateCredential(storage, "seed", req, now);
  assert.deepEqual(await send(a, 0), { status: 200, value: "seed" });
  assert.deepEqual(await send(b, 1000), { status: 409 });
  assert.deepEqual(await send({ ...a, action: "renew", value: "fresh" }, 60_000), { status: 204 });
  assert.deepEqual(await send(b, 100_000), { status: 409 });
  assert.deepEqual(await send(b, 160_000), { status: 200, value: "fresh" });
  assert.deepEqual(await send({ ...a, action: "release", value: "stale" }, 161_000), { status: 410 });
  assert.deepEqual(await send({ ...b, action: "release", value: "new" }, 162_000), { status: 204 });
  assert.deepEqual(await send(a, 163_000), { status: 200, value: "new" });
});

test("replacing or removing the vault secret invalidates outstanding leases", async () => {
  const storage = store();
  const a = await request("old", "a");
  const b = await request("replacement", "b");
  await updateCredential(storage, "old", a);
  await updateCredential(storage, "old", { ...a, action: "renew", value: "old refresh" });
  assert.deepEqual(await updateCredential(storage, "", a), { status: 403 });
  assert.deepEqual(await updateCredential(storage, "replacement", a), { status: 403 });
  assert.deepEqual(await updateCredential(storage, "replacement", b), { status: 200, value: "replacement" });
  assert.deepEqual(await updateCredential(storage, "replacement", { ...a, action: "release", value: "old" }), { status: 403 });
});

test("the last owner can renew and release late, and retry a release whose response was lost", async () => {
  const storage = store();
  const a = await request("seed", "a");
  const b = await request("seed", "b");
  await updateCredential(storage, "seed", a, 0);
  assert.deepEqual(await updateCredential(storage, "seed", { ...a, action: "renew" }, 95_000), { status: 204 });
  assert.deepEqual(await updateCredential(storage, "seed", b, 96_000), { status: 409 });
  const release = { ...a, action: "release", value: "fresh" } as const;
  assert.deepEqual(await updateCredential(storage, "seed", release, 190_000), { status: 204 });
  assert.deepEqual(await updateCredential(storage, "seed", release, 191_000), { status: 204 });
  assert.deepEqual(await updateCredential(storage, "seed", b, 192_000), { status: 200, value: "fresh" });
  assert.deepEqual(await updateCredential(storage, "seed", release, 193_000), { status: 410 });
});

test("only the job nodes that name a secret receive it, within the hub's repo grant", async () => {
  const allowedRepos = [{ owner: "acme", repo: "api" }];
  const env = {
    ACCOUNTS: { claude: { secrets: ["AUTH"] } },
    OUTPOST_SECRETS: [
      { name: "DB", binding: "DB_SECRET", allowedRepos },
      { name: "TOKEN", binding: "TEST_TOKEN", allowedRepos, jobsOnly: true },
    ],
    AUTH: { get: async () => "login" },
    DB_SECRET: { get: async () => "database" },
    TEST_TOKEN: { get: async () => "test" },
  };
  const get = (requested?: string[], repo = "acme/api") => containerCredentials(env, ["claude"], repo, requested);
  assert.deepEqual(await get(), { AUTH: "login", DB: "database" });
  assert.deepEqual(await get([]), { AUTH: "login" });
  assert.deepEqual(await get(["TOKEN"]), { AUTH: "login", TOKEN: "test" });
  await assert.rejects(get(["TOKEN"], "acme/public"), /Missing required job secrets/);
  await assert.rejects(get(["MISSING"]), /MISSING/);
  env.TEST_TOKEN.get = async () => "";
  await assert.rejects(get(["TOKEN"]), /TOKEN/);
});

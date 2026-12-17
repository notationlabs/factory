import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { parseEnv } from "node:util";
import { recordSecretValue, scrubSecretValues } from "@notation/core";
import { COMPATIBILITY_DATE } from "../../implementations/code.ts";
import { cloudflare, cloudflareOrNone } from "../../lib/deployment/cloudflare-api.ts";

export const testName = () => `fx-e2e-${randomBytes(8).toString("hex")}`;

export const credentials = (files: string[] = []) => {
  const env: NodeJS.ProcessEnv = files.length
    ? Object.assign(Object.create(null), ...files.map((file) => parseEnv(readFileSync(file, "utf8"))))
    : process.env;
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  const token = env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !/^[a-f0-9]{32}$/.test(accountId) || !token) {
    throw new Error("Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN for a Cloudflare test account.");
  }
  recordSecretValue(token);
  recordSecretValue(accountId);
  process.env.CLOUDFLARE_ACCOUNT_ID = accountId;
  process.env.CLOUDFLARE_API_TOKEN = token;
  const buildsToken = env.CLOUDFLARE_BUILDS_TOKEN;
  if (buildsToken) recordSecretValue(buildsToken);
  return { accountId, token, buildsToken };
};

export type Account = ReturnType<typeof credentials>;

const failure = (error: unknown): string => {
  if (error instanceof SuppressedError) return `${failure(error.suppressed)}\nCleanup failed: ${failure(error.error)}`;
  return error instanceof Error ? error.message : String(error);
};

export const redact = (error: unknown) => new Error(scrubSecretValues(failure(error)));

export const waitFor = async <T>(what: string, check: () => Promise<T | false>, timeout = 90_000) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    const result = await check();
    if (result) return result;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${what}.`);
    await delay(2000);
  }
};

type Worker = { id: string; name: string; tags?: string[]; subdomain: { enabled: boolean; previews_enabled: boolean; url: string } };
type Version = { id: string };

export const workerFixture = async ({ accountId, token }: Account, name: string, enabled = false, tags?: string[]) => {
  assert.match(name, /^fx-e2e-[a-f0-9]{16}(-[a-f0-9]{12})?$/);
  const workers = `/accounts/${accountId}/workers/workers`;
  const reserved = await cloudflare<Worker>(token, "POST", workers, { name, tags, subdomain: { enabled, previews_enabled: false } });
  assert.equal(reserved.name, name);
  assert.match(reserved.id, /^[a-f0-9-]{20,40}$/);
  const path = `${workers}/${reserved.id}`;
  const read = () => cloudflareOrNone<Worker>(token, "GET", path);
  const verify = async () => {
    const current = await read();
    assert.equal(current?.id, reserved.id);
    assert.equal(current?.name, name);
    return current;
  };
  return {
    id: reserved.id,
    name,
    verify,
    async url() {
      const { subdomain } = await cloudflare<{ subdomain: string }>(token, "GET", `/accounts/${accountId}/workers/subdomain`);
      const url = `https://${name}.${subdomain}.workers.dev`;
      assert.equal(reserved.subdomain.url, url);
      assert.equal(reserved.subdomain.enabled, true);
      return url;
    },
    versions: () => cloudflare<Version[]>(token, "GET", `${path}/versions`),
    async deploy(files: Record<string, string>, options: Record<string, unknown>) {
      const current = await verify();
      assert.equal(current.subdomain.enabled, enabled);
      assert.equal(current.subdomain.previews_enabled, false);
      return cloudflare<Version>(token, "POST", `${path}/versions?deploy=true`, {
        compatibility_date: COMPATIBILITY_DATE,
        compatibility_flags: ["nodejs_compat", "global_fetch_strictly_public"],
        main_module: "entry.mjs",
        modules: Object.entries(files).map(([name, code]) => ({
          name, content_type: "application/javascript+module", content_base64: Buffer.from(code).toString("base64"),
        })),
        ...options,
      });
    },
    async remove() {
      await verify();
      await cloudflare(token, "DELETE", path);
      await waitFor(`deletion of ${name}`, async () => !await read());
    },
  };
};

export const live = { type: "durable-object", storage: "sqlite" };
export const durableObject = (name: string, class_name: string) => ({ type: "durable_object_namespace", name, class_name });
export const secret = (name: string, text: string) => {
  recordSecretValue(text);
  return { name, type: "secret_text", text };
};

export const waitForAuth = async (url: string) => {
  await waitFor("Worker authentication", async () => {
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(10_000) });
    await response.body?.cancel();
    return response.status === 401;
  });
};

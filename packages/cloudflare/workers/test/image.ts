import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { containers } from "@notation/cloudflare/resources";
import { createResourceRegistry, NodeDurableRuntime, runHoldingDeployment } from "@notation/core";
import { collectResourceGraph } from "@notation/resource";
import { cloudflare } from "../../lib/deployment/cloudflare-api.ts";
import { type Account, testName, waitFor } from "./cloudflare.ts";

const registry = "registry.cloudflare.com";

// Notation calls docker login. Use the current daemon with a private auth file so the test won't replace a saved login.
const build = async (repository: string) => {
  const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", timeout: 30_000 }).trim();
  const plugin = docker("info", "--format", '{{range .ClientInfo.Plugins}}{{if eq .Name "buildx"}}{{.Path}}{{end}}{{end}}');
  const host = docker("context", "inspect", "--format", "{{.Endpoints.docker.Host}}");
  assert.ok(plugin && host, "The live Container test needs Docker with Buildx.");
  const directory = mkdtempSync(join(tmpdir(), "factory-docker-"));
  const env = { DOCKER_HOST: process.env.DOCKER_HOST, DOCKER_CONTEXT: process.env.DOCKER_CONTEXT, DOCKER_CONFIG: process.env.DOCKER_CONFIG };
  const scope = { app: repository, stage: "test" };
  const runtime = new NodeDurableRuntime({ deployment: scope, databasePath: ":memory:" });
  try {
    writeFileSync(join(directory, "config.json"), JSON.stringify({
      auths: { [registry]: {} }, cliPluginsExtraDirs: [dirname(plugin)],
    }), { mode: 0o600 });
    delete process.env.DOCKER_CONTEXT;
    process.env.DOCKER_CONFIG = directory;
    process.env.DOCKER_HOST = host;
    const { ContainerImage } = containers;
    const id = "container:deployment:image";
    const { resources } = await collectResourceGraph(() => {
      new ContainerImage(id, { config: { Repository: repository, Context: join(import.meta.dirname, "../../lib/deployment") } });
    }, { scope });
    await runHoldingDeployment({
      runtime, resources, registry: createResourceRegistry([ContainerImage]), executionId: crypto.randomUUID(), workflowId: "deploy",
    });
    const record = await runtime.state.get(id);
    const image = record?.output.Image;
    const tag = record?.params.Tag;
    assert.ok(typeof image === "string" && typeof tag === "string", "Missing image or tag in Notation state.");
    return { image, tag };
  } finally {
    runtime.close();
    for (const [name, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(directory, { recursive: true, force: true });
  }
};

// Both Notation and Wrangler leave pushed tags behind. Never run registry-wide garbage collection.
export const removeImage = async (account: Account, repository: string, tag: string, image: string) => {
  const [path, digest] = image.split("@");
  assert.match(digest, /^sha256:[0-9a-f]{64}$/);
  assert.match(tag, /^([0-9a-f]{8}|[0-9a-f]{32})$/);
  assert.match(repository, /^fx-e2e-[a-f0-9]{16}(-[a-f0-9]{12})?$/);
  const { password, account_id } = await cloudflare<{ password: string; account_id: string }>(
    account.token, "POST", `/accounts/${account.accountId}/containers/registries/${registry}/credentials`,
    { expiration_minutes: 15, permissions: ["push", "pull"] },
  );
  assert.ok(path === `${registry}/${account_id}/${repository}`);
  const manifest = async (ref: string, method = "HEAD") => {
    const response = await fetch(`https://${registry}/v2/${account_id}/${repository}/manifests/${ref}`, {
      method, redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: {
        Authorization: `Basic ${Buffer.from(`v1:${password}`).toString("base64")}`,
        Accept: "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json",
      },
    });
    if (method === "HEAD" && response.status === 404) return;
    assert.ok(response.ok, `${method} ${repository} manifest failed (${response.status}).`);
    return response.headers.get("Docker-Content-Digest");
  };
  assert.equal(await manifest(tag), digest);
  await manifest(tag, "DELETE");
  await waitFor(`deletion of ${repository}`, async () => await manifest(tag) === undefined && await manifest(digest) === undefined, 300_000);
};

export const deployerImage = async (account: Account, cleanup: AsyncDisposableStack) => {
  const repository = testName();
  const { image, tag } = await build(repository);
  const [path, digest] = image.split("@");
  assert.match(digest, /^sha256:[0-9a-f]{64}$/);
  assert.match(path, /^registry\.cloudflare\.com\/[a-f0-9]{32}\/fx-e2e-[a-f0-9]{16}$/);
  assert.equal(path.split("/").at(-1), repository);
  cleanup.defer(async () => {
    await removeImage(account, repository, tag, image);
    execFileSync("docker", ["image", "rm", `${path}:${tag}`], { stdio: "ignore" });
  });
  return image;
};

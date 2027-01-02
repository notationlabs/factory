import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import * as v from "valibot";
import { parseTimeout } from "../../factory/lib/timeout.ts";
import { AuthorizedKeySchema } from "./outpost-settings.ts";
import { imageSource, instanceType, sourceHash, sshConfig, wranglerConfig } from "./outpost-source.ts";

const DOCKERFILE = "FROM oven/bun:1-debian\nRUN apt-get install -y git\n";
const accounts = { claude: { setup: "install claude\n" }, droid: { setup: "install droid\n" } };
const container = { runtimes: ["claude"], policies: [], files: {} };
const SETTINGS = {
  accountId: "account",
  namespace: "outposts",
  prefix: "outpost",
  deployer: "factory-deployer",
  router: "https://router.example.workers.dev",
  routerWorker: "factory-router",
  compatibilityDate: "2026-10-12",
  sleepAfter: "10m",
  state: "sqlite" as const,
  maxInstances: 5,
};

const runDocker = (t: TestContext, command: string, behavior: string) => {
  const dir = mkdtempSync(join(tmpdir(), "factory-docker-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { source } = imageSource(container, {}, accounts, DOCKERFILE);
  const bin = source[".env"]!.trim().split("=")[1]!;
  writeFileSync(join(dir, bin), source[bin.slice(2)]!, { mode: 0o755 });
  writeFileSync(join(dir, "docker"), `#!/bin/sh
echo "$@" >> calls
${behavior}
`, { mode: 0o755 });
  writeFileSync(join(dir, "sleep"), "#!/bin/sh\necho sleep \"$@\" >> calls\n", { mode: 0o755 });
  const result = spawnSync(bin, [command, "image:tag"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
  });
  assert.ifError(result.error);
  return { ...result, calls: readFileSync(join(dir, "calls"), "utf8").trim().split("\n") };
};

const timeout = 'echo "net/http: timeout awaiting response headers" >&2\nexit 17';

test("a registry timeout retries the same push and returns Docker's output", (t) => {
  const result = runDocker(t, "push", `if [ -e attempted ]; then echo pushed; exit 0; fi\ntouch attempted\n${timeout}`);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "pushed\n");
  assert.match(result.stderr, /timeout awaiting response headers/);
  assert.deepEqual(result.calls, ["push image:tag", "sleep 30", "push image:tag"]);
});

test("a push that keeps timing out fails after three retries", (t) => {
  const result = runDocker(t, "push", timeout);
  assert.equal(result.status, 17);
  const push = "push image:tag";
  assert.deepEqual(result.calls, [push, "sleep 30", push, "sleep 60", push, "sleep 120", push]);
});

test("Docker build timeouts and rejected pushes fail immediately", (t) => {
  const build = runDocker(t, "build", timeout);
  assert.equal(build.status, 17);
  assert.deepEqual(build.calls, ["build image:tag"]);
  const push = runDocker(t, "push", 'echo denied >&2\nexit 23');
  assert.equal(push.status, 23);
  assert.equal(push.stderr, "denied\n");
  assert.deepEqual(push.calls, ["push image:tag"]);
});

/** The lines of Factory's layers, in order, as a pattern. */
const LAYERS =
  /USER root\nCOPY --from=oven\/bun:1-debian \/usr\/local\/bin\/bun \/usr\/local\/bin\/bun\n[\s\S]*RUN command -v earlyoom [\s\S]*apt-get install -y --no-install-recommends earlyoom[\s\S]*COPY factory-runtimes \/tmp\/factory-runtimes\n[\s\S]*useradd[\s\S]*USER root\nENV HOME=\/data\/home\nWORKDIR \/data\/home\n/;

test("a container with no image gets the default Dockerfile, with Factory's layers and its runtimes' setups", () => {
  const { source, image, context } = imageSource(container, {}, accounts, DOCKERFILE);
  assert.equal(image, "./Dockerfile");
  assert.equal(context, ".");
  assert.equal(source["factory-runtimes/claude.sh"], "install claude\n");
  assert.equal(source["factory-runtimes/droid.sh"], undefined);
  assert.ok(source.Dockerfile!.startsWith(DOCKERFILE));
  assert.match(source.Dockerfile!, LAYERS);
});

test("a failed installer stops the image build before the next runtime can hide the failure", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "factory-runtimes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { source } = imageSource(
    { ...container, runtimes: ["codex", "droid"], image: "./Dockerfile" },
    { Dockerfile: DOCKERFILE },
    { codex: { setup: "exit 17" }, droid: { setup: "echo installed-droid" } },
    DOCKERFILE,
  );
  for (const id of ["codex", "droid"]) {
    writeFileSync(join(dir, `${id}.sh`), source[`.factory/factory-runtimes/${id}.sh`]!);
  }
  const command = source.Dockerfile!.replaceAll("\\\n", " ").split("\n")
    .find((line) => line.startsWith("RUN ") && line.includes("/tmp/factory-runtimes/"));
  assert.ok(command);
  const result = spawnSync("sh", ["-c", command.slice(4).replaceAll("/tmp/factory-runtimes", '"$1"'), "sh", dir], { encoding: "utf8" });
  assert.equal(result.status, 17);
  assert.doesNotMatch(result.stdout, /installed-droid/);
});

test("a container with no runtimes gets Factory's layers with no setups", () => {
  const { source } = imageSource({ ...container, runtimes: [] }, {}, accounts, DOCKERFILE);
  assert.match(source.Dockerfile!, /lists no runtimes/);
  assert.doesNotMatch(source.Dockerfile!, /factory-runtimes/);
  assert.match(source.Dockerfile!, /useradd[\s\S]*USER root\n/);
});

test("a container with its own image gets its Dockerfile, with Factory's layers, and the setups in its .factory context", () => {
  const own = "FROM node:24-bookworm\nUSER node";
  const { source, image, context } = imageSource(
    { ...container, image: "./images/Dockerfile" },
    { "images/Dockerfile": own },
    accounts,
    DOCKERFILE,
  );
  assert.equal(image, "./Dockerfile");
  assert.equal(context, "./.factory");
  assert.equal(source[".factory/factory-runtimes/claude.sh"], "install claude\n");
  assert.ok(source.Dockerfile!.startsWith(`${own}\n\n`));
  assert.doesNotMatch(source.Dockerfile!, /oven\/bun:1-debian\nRUN apt-get install -y git/);
  assert.match(source.Dockerfile!, LAYERS);
});

test("a container with its own image and a runtime that has no setup leaves it to the image", () => {
  const { source } = imageSource({ ...container, image: "Dockerfile" }, { Dockerfile: "FROM debian" }, {}, DOCKERFILE);
  assert.equal(source[".factory/factory-runtimes/claude.sh"], undefined);
  assert.match(source.Dockerfile!, /lists no runtimes/);
  assert.ok(source.Dockerfile!.includes(`ENV FACTORY_IMAGE_RUNTIMES=${encodeURIComponent(JSON.stringify(container.runtimes))}`));
});

test("a container with no image and a runtime that has no setup fails its deploy", () => {
  assert.throws(() => imageSource(container, {}, {}, DOCKERFILE), /no setup for the runtime claude/);
});

test("a container whose image doesn't exist fails its deploy", () => {
  assert.throws(() => imageSource({ ...container, image: "./Dockerfile" }, {}, accounts, DOCKERFILE), /\.factory\/Dockerfile doesn't exist/);
});

test("a container with no instance type gets standard-1", () => {
  assert.equal(instanceType(container), "standard-1");
});

test("a container gets the instance type it names", () => {
  assert.equal(instanceType({ ...container, instanceType: "standard-3" }), "standard-3");
});

test("a container with an instance type that Cloudflare doesn't have fails its deploy", () => {
  assert.throws(() => instanceType({ ...container, instanceType: "huge" }), /no instance type `huge`/);
});

test("an outpost Worker binds the router's service gateway, and names its repo and container in its vars", () => {
  const image = imageSource(container, {}, accounts, DOCKERFILE);
  const config = JSON.parse(wranglerConfig(SETTINGS, "outpost-abc", "acme/api", "dev", container, image));
  assert.deepEqual(
    config.services.find((service: { binding: string }) => service.binding === "SERVICES"),
    { binding: "SERVICES", service: "factory-router", entrypoint: "ServiceGateway" },
  );
  assert.equal(config.vars.REPO, "acme/api");
  assert.equal(config.vars.CONTAINER, "dev");
  assert.deepEqual(config.vars.RUNTIMES, container.runtimes);
});

test("a container with a custom size gets Wrangler's custom instance type", () => {
  assert.deepEqual(instanceType({ ...container, instanceType: { vcpu: 2, memoryMib: 10240, diskMb: 16000 } }), {
    vcpu: 2,
    memory_mib: 10240,
    disk_mb: 16000,
  });
});

test("a container with a custom size under Cloudflare's minimum fails its deploy", () => {
  assert.throws(
    () => instanceType({ ...container, instanceType: { vcpu: 1, memoryMib: 128, diskMb: 4000 } }),
    /memoryMib 256, and the container asks for 128/,
  );
});

test("SSH is on only with authorized keys, which wrangler.json takes as name and public_key", () => {
  assert.deepEqual(sshConfig(), {});
  assert.deepEqual(sshConfig([{ name: "alice", publicKey: "ssh-ed25519 AAAAC3Nz alice@laptop" }]), {
    ssh: { enabled: true },
    authorized_keys: [{ name: "alice", public_key: "ssh-ed25519 AAAAC3Nz alice@laptop" }],
  });
});

test("an authorized key must be an ssh-ed25519 key", () => {
  assert.ok(v.safeParse(AuthorizedKeySchema, { name: "alice", publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIC0chNcj alice" }).success);
  const rsa = v.safeParse(AuthorizedKeySchema, { name: "bob", publicKey: "ssh-rsa AAAAB3NzaC1yc2E bob" });
  assert.ok(!rsa.success);
  assert.match(rsa.issues[0].message, /ssh-ed25519/);
});

/** The hash of a container's source when `.factory/` has `files`. */
const hashOf = (image: string | undefined, files: Record<string, string>, executables: string[] = []) => {
  const { source, reads } = imageSource({ ...container, ...(image && { image }) }, files, accounts, DOCKERFILE);
  const own = Object.fromEntries(Object.entries(files).map(([path, content]) => [`.factory/${path}`, content]));
  return sourceHash({ ...own, ...source }, executables.map((path) => `.factory/${path}`), Object.keys(files), reads);
};

test("only the files that a container's image reads change the hash of its source", async () => {
  const files = { Dockerfile: "FROM debian\nCOPY setup.sh /\n", "setup.sh": "a", "prompt.md": "a", "ci.Dockerfile": "FROM node" };
  const hash = await hashOf("Dockerfile", files);
  assert.equal(await hashOf("Dockerfile", { ...files, "prompt.md": "b", "ci.Dockerfile": "FROM bun", "new.ts": "" }, ["prompt.md"]), hash);
  assert.notEqual(await hashOf("Dockerfile", { ...files, "setup.sh": "b" }), hash);
  assert.notEqual(await hashOf("Dockerfile", files, ["setup.sh"]), hash);
  assert.notEqual(await hashOf("Dockerfile", { ...files, Dockerfile: "FROM node\nCOPY setup.sh /\n" }), hash);
  assert.equal(await hashOf(undefined, files), await hashOf(undefined, {}));
});

test("a rollout leaves an instance alone for longer than a run of 12 hours", () => {
  const { containers } = JSON.parse(wranglerConfig(SETTINGS, "outpost-abc", "acme/api", "dev", container, imageSource(container, {}, accounts, DOCKERFILE)));
  assert.ok(containers[0].rollout_active_grace_period * 1000 > parseTimeout("12h")!);
});

test("only a container that the hub runs as a Sprite gets its size as a var, so the others aren't built again", () => {
  const configOf = (settings: typeof SETTINGS, name: string) =>
    JSON.parse(wranglerConfig(settings, "outpost-abc", "acme/api", name, { ...container, instanceType: "standard-4" }, imageSource(container, {}, accounts, DOCKERFILE)));
  const settings = { ...SETTINGS, sprites: [{ repo: "Acme/API", container: "dev" }] };
  assert.deepEqual(configOf(settings, "dev").vars.SPRITE, { cpus: 4, memoryGb: 12, diskGb: 20 });
  assert.deepEqual(configOf(settings, "review"), configOf(SETTINGS, "review"));
});

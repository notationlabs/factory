import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { Server as HttpsServer } from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { functionBuildOptions } from "@notation/build";
import { sources } from "@notation/std/stateless";
import { rolldown } from "rolldown";
import { COMPATIBILITY_DATE } from "../../implementations/code.ts";

export const listen = async (t: TestContext, server: Server | HttpsServer) => {
  server.listen(0, "127.0.0.1");
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const protocol = "setSecureContext" in server ? "https" : "http";
  return `${protocol}://127.0.0.1:${address.port}`;
};

export const workerModule = async (file: string) => {
  const bundle = await rolldown({
    input: join(import.meta.dirname, file), platform: "neutral", tsconfig: false,
    external: [/^cloudflare:/, /^node:/], resolve: { conditionNames: ["workerd", "worker", "import", "default"] },
  });
  const { output } = await bundle.generate({ format: "esm", codeSplitting: false });
  await bundle.close();
  return output[0].code;
};

export const stateModules = async () => {
  return {
    "entry.mjs": `import state, {OutpostState} from './state.mjs';
        export {OutpostState}; export default {fetch(request, env) {
          return state.fetch(request, {STATE_DO:env.STATE_DO, STATE_TOKEN:{get:async()=>env.TEST_TOKEN}});
        }}`,
    "state.mjs": await workerModule("../outpost-state.ts"),
  };
};

export const testTLS = (t: TestContext) => {
  const directory = mkdtempSync(join(tmpdir(), "factory-tls-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
    "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", "key.pem", "-out", "cert.pem"], { cwd: directory, stdio: "ignore" });
  const cert = readFileSync(join(directory, "cert.pem"), "utf8");
  const key = readFileSync(join(directory, "key.pem"), "utf8");
  return { directory, cert, key };
};

export const stateStore = async (t: TestContext) => {
  const { directory, cert: httpsCert, key: httpsKey } = testTLS(t);
  const ca = getCACertificates();
  t.after(() => setDefaultCACertificates(ca));
  setDefaultCACertificates([...ca, httpsCert]);
  const { Miniflare, convertV4MiniflareOptions } = createRequire(import.meta.resolve("wrangler"))("miniflare");
  const token = crypto.randomUUID();
  const store = new Miniflare(convertV4MiniflareOptions({
    name: "state", host: "127.0.0.1", port: 0, cf: false, https: true, httpsCert,
    httpsKey, modulesRoot: directory,
    modules: Object.entries(await stateModules()).map(([file, contents]) => ({
      type: "ESModule", path: join(directory, file), contents,
    })),
    compatibilityDate: COMPATIBILITY_DATE, compatibilityFlags: ["nodejs_compat"], bindings: { TEST_TOKEN: token },
    durableObjects: { STATE_DO: { className: "OutpostState", useSQLite: true } },
  }));
  t.after(() => store.dispose());
  const url = (await store.ready).origin;
  assert.equal((await fetch(url, { headers: { Authorization: "Bearer wrong" } })).status, 401);
  const key = `FACTORY_TEST_${crypto.randomUUID().replaceAll("-", "")}`;
  process.env[key] = token;
  t.after(() => { delete process.env[key]; });
  const credentials = new sources.Env("state-token", { config: { key } }).credentials.value;
  return { url, token, httpsCert, state: { url, token: credentials } };
};

export const deployerCode = async () => {
  const options = functionBuildOptions("workerd");
  const bundle = await rolldown({
    ...options.input, input: join(import.meta.dirname, "../deployer.ts"),
    plugins: [options.input.plugins, {
      name: "test-outpost-inputs",
      resolveId(id) { if (id === "factory:dockerfile" || id === "factory:runner-modules") return id; },
      load(id) {
        if (id === "factory:dockerfile") return `export default ${JSON.stringify(readFileSync(new URL("../../image/Dockerfile", import.meta.url), "utf8"))}`;
        if (id === "factory:runner-modules") return "export default {}";
      },
    }],
  });
  const { output } = await bundle.generate({ ...options.output, codeSplitting: false });
  await bundle.close();
  return output[0].code;
};

export const buildWatch = async (t: TestContext) => {
  const { Miniflare, convertV4MiniflareOptions } = createRequire(import.meta.resolve("wrangler"))("miniflare");
  const hub = new Miniflare(convertV4MiniflareOptions({
    name: "deployer", host: "127.0.0.1", port: 0, cf: false, modulesRoot: import.meta.dirname,
    modules: [
      { type: "ESModule", path: join(import.meta.dirname, "test.mjs"), contents: `
        import Deployer, { ContainerProxy, OutpostDeployment, BuildWatch } from "./deployer.mjs";
        import { approveBuild } from "./approve-build.mjs";
        export { ContainerProxy, BuildWatch };
        export default { async fetch(request, env, ctx) {
          if (new URL(request.url).pathname === "/_factory/publish") {
            const deployer = new Deployer(ctx, { ...env, FACTORY_ROOT_KEY: { get: async () => "test-root" } });
            return approveBuild(request, deployer);
          }
          const props = { containerId: "test", className: OutpostDeployment.name, enableInternet: false };
          return ctx.exports.ContainerProxy({ props }).fetch(request);
        } };` },
      { type: "ESModule", path: join(import.meta.dirname, "approve-build.mjs"), contents: await workerModule("../approve-build.ts") },
      { type: "ESModule", path: join(import.meta.dirname, "deployer.mjs"), contents: await deployerCode() },
    ],
    compatibilityDate: COMPATIBILITY_DATE, compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
    kvNamespaces: ["FACTORY_KV"],
    durableObjects: { BUILDS: { className: "BuildWatch", useSQLite: true } },
  }));
  t.after(() => hub.dispose());
  await hub.ready;
  return hub;
};

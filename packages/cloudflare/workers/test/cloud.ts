import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { BuildReport } from "@notation/factory/router";
import type { WorkersBuild } from "../../lib/builds.ts";

type TestBuild = WorkersBuild & { repo: string };

/**
 * Starts a server that stands in for the services that a deploy calls. It has
 * the parts of the Cloudflare API that deploy outposts, the Artifacts repos as
 * real Git repos, and the router's `/builds` route.
 */
export const testCloud = async (t: TestContext) => {
  const root = mkdtempSync(join(tmpdir(), "factory-cloud-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();

  const repos = new Map<string, string>();
  const workers = new Map<string, string>();
  const triggers = new Map<string, { id: string; repo: string; repoId: string }>();
  const builds: TestBuild[] = [];
  const reports: BuildReport[] = [];
  const buildTokens: { build_token_uuid: string; cloudflare_token_id: string }[] = [];
  // The writes since the last `take`.
  let log: string[] = [];
  // Makes the next request whose `<method> <path>` matches fail. With `after`,
  // the request takes effect first, as when a reply is lost.
  let fault: { match: RegExp; after?: boolean } | undefined;
  let ids = 0;
  const id = (kind: string) => `${kind}-${++ids}`;

  const startBuild = (repo: string) => {
    const build: TestBuild = {
      build_uuid: id("build"), status: "running", build_outcome: null, repo,
      build_trigger_metadata: { commit_hash: git("-C", `${repo}.git`, "rev-parse", "main") },
    };
    builds.unshift(build);
    log.push("build");
    return build;
  };

  const gitBackend = (path: string, query: string, method: string, headers: Record<string, any>, input: Buffer) => {
    const output = execFileSync("git", ["http-backend"], {
      input, cwd: root, stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: path, QUERY_STRING: query, REQUEST_METHOD: method,
        CONTENT_TYPE: headers["content-type"], CONTENT_LENGTH: String(input.length),
      },
    });
    const end = output.indexOf("\r\n\r\n");
    const lines = output.subarray(0, end).toString().split("\r\n").map((line) => line.split(": ", 2) as [string, string]);
    if (path.endsWith("/git-receive-pack")) {
      const repo = path.slice(1).split(".git/")[0]!;
      log.push("push");
      if ([...triggers.values()].some((trigger) => trigger.repoId === repos.get(repo))) startBuild(repo);
    }
    return { headers: lines.filter(([name]) => name !== "Status"), body: output.subarray(end + 4) };
  };

  /** Answers an API call with its result, or with undefined for a 404. */
  const api = (method: string, path: string, body: any): unknown => {
    const route = `${method} ${path.replace("/client/v4/accounts/acc", "")}`;
    const match = (pattern: RegExp) => pattern.exec(route)?.slice(1).map(decodeURIComponent);
    let m: string[] | undefined;
    if ((m = match(/^GET \/artifacts\/namespaces\/ns\/repos\/(.+)$/))) {
      return repos.has(m[0]!) ? { id: repos.get(m[0]!), name: m[0], remote: `https://git.test/${m[0]}.git` } : undefined;
    }
    if (route === "POST /artifacts/namespaces/ns/repos") {
      repos.set(body.name, id("repo"));
      git("init", "-q", "--bare", "--initial-branch=main", `${body.name}.git`);
      git("-C", `${body.name}.git`, "config", "http.receivepack", "true");
      log.push("create repo");
      return { id: repos.get(body.name) };
    }
    if ((m = match(/^DELETE \/artifacts\/namespaces\/ns\/repos\/(.+)$/))) {
      if (!repos.delete(m[0]!)) return undefined;
      rmSync(join(root, `${m[0]}.git`), { recursive: true });
      log.push("delete repo");
      return {};
    }
    if (route === "POST /artifacts/namespaces/ns/tokens") return { plaintext: "git-token" };
    if ((m = match(/^GET \/workers\/services\/(.+)$/))) {
      return workers.has(m[0]!) ? { default_environment: { script: { tag: workers.get(m[0]!) } } } : undefined;
    }
    if ((m = match(/^PUT \/workers\/scripts\/(.+)$/))) {
      if (!workers.has(m[0]!)) workers.set(m[0]!, id("tag"));
      log.push("create worker");
      return { tag: workers.get(m[0]!) };
    }
    if ((m = match(/^DELETE \/workers\/scripts\/(.+)$/))) {
      const tag = workers.get(m[0]!);
      if (!tag) return undefined;
      workers.delete(m[0]!);
      triggers.delete(tag);
      log.push("delete worker");
      return {};
    }
    if (route === "GET /containers/applications") return [];
    if (route === "GET /builds/tokens") return buildTokens;
    if (route === "POST /builds/tokens") {
      buildTokens.push({ build_token_uuid: id("bt"), cloudflare_token_id: body.cloudflare_token_id });
      return buildTokens.at(-1);
    }
    if (path === "/client/v4/user/tokens/verify") return { id: "user-token" };
    if (route === "POST /builds/workers") {
      triggers.set(body.script_tag, { id: id("trigger"), repo: body.git_repository.repo_name, repoId: body.git_repository.repo_id });
      log.push("create trigger");
      return {};
    }
    if ((m = match(/^GET \/builds\/workers\/(.+)\/triggers$/))) {
      const trigger = triggers.get(m[0]!);
      return trigger ? [{ trigger_uuid: trigger.id }] : [];
    }
    if ((m = match(/^GET \/builds\/workers\/(.+)\/builds$/))) {
      const name = [...workers].find(([, tag]) => tag === m![0])?.[0];
      return builds.filter(({ repo }) => repo === name);
    }
    if ((m = match(/^POST \/builds\/triggers\/(.+)\/builds$/))) {
      const trigger = [...triggers.values()].find((trigger) => trigger.id === m![0]);
      return trigger && { build_uuid: startBuild(trigger.repo).build_uuid };
    }
    if ((m = match(/^DELETE \/builds\/triggers\/(.+)$/))) {
      const tag = [...triggers].find(([, trigger]) => trigger.id === m![0])?.[0];
      if (!tag) return undefined;
      triggers.delete(tag);
      log.push("delete trigger");
      return {};
    }
    if ((m = match(/^PUT \/builds\/builds\/(.+)\/cancel$/))) {
      Object.assign(builds.find(({ build_uuid }) => build_uuid === m![0])!, { status: "stopped", build_outcome: "cancelled" });
      log.push("cancel build");
      return {};
    }
    throw new Error(`The test's Cloudflare has no ${route}.`);
  };

  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const input = Buffer.concat(chunks);
    const { pathname, search } = new URL(request.url!, "http://localhost");
    const [, host] = pathname.split("/");
    const path = pathname.slice(host!.length + 1);
    const method = request.method!;
    const failing = fault?.match.test(`${method} ${path}`) ? fault : undefined;
    if (failing) fault = undefined;
    try {
      if (failing && !failing.after) return response.writeHead(500).end("fault");
      if (host === "git.test") {
        const result = gitBackend(path, search.slice(1), method, request.headers, input);
        for (const [name, value] of result.headers) response.setHeader(name, value);
        return response.end(result.body);
      }
      if (host === "router.test") {
        reports.push(JSON.parse(input.toString()).report);
        return response.end("{}");
      }
      const json = request.headers["content-type"] === "application/json" ? JSON.parse(input.toString()) : undefined;
      const result = api(method, path, json);
      if (failing) return response.writeHead(500).end("fault");
      response.writeHead(result === undefined ? 404 : 200).end(JSON.stringify({ success: result !== undefined, result }));
    } catch (error) {
      response.writeHead(500).end(String(error));
    }
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    repos, workers, triggers, builds, buildTokens, git,
    take: () => log.splice(0),
    takeReports: () => reports.splice(0).map(({ container, ref, state }) => `${container} ${ref} ${state}`),
    failNext: (match: RegExp, after = false) => { fault = { match, after }; },
    finish: (outcome: WorkersBuild["build_outcome"]) => Object.assign(builds[0]!, { status: "stopped", build_outcome: outcome }),
  };
};

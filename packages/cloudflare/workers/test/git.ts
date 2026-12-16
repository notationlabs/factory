import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { listen } from "./workerd.ts";

export const gitServer = async (t: TestContext) => {
  const root = mkdtempSync(join(tmpdir(), "factory-git-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" };
  const command = (...args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  command("init", "--bare", "--initial-branch=main", "outpost.git");
  command("-C", "outpost.git", "config", "http.receivepack", "true");
  let pushes = 0;
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== "Bearer local-test") return response.writeHead(401).end();
    const { pathname, search } = new URL(request.url!, "http://localhost");
    if (pathname === "/outpost.git/git-receive-pack") pushes++;
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const input = Buffer.concat(chunks);
    const result = execFileSync("git", ["http-backend"], {
      input, cwd: root, stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: pathname, QUERY_STRING: search.slice(1), REQUEST_METHOD: request.method,
        CONTENT_TYPE: request.headers["content-type"], CONTENT_LENGTH: String(input.length),
        HTTP_GIT_PROTOCOL: request.headers["git-protocol"]?.toString(),
      },
    });
    const boundary = result.indexOf("\r\n\r\n");
    for (const line of result.subarray(0, boundary).toString().split("\r\n")) {
      const [name, value] = line.split(": ", 2);
      if (name === "Status") response.statusCode = parseInt(value!, 10);
      else response.setHeader(name!, value!);
    }
    response.end(result.subarray(boundary + 4));
  });
  const origin = await listen(t, server);
  return { url: `${origin}/outpost.git`, command, pushes: () => pushes };
};

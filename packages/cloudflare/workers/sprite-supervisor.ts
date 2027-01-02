/** The header with which a Sprite and its outpost Worker prove themselves to each other. */
export const MACHINE_HEADER = "x-factory-machine";

/** The size of a body that the supervisor forwards, since `fetch` doesn't send `content-length` with a stream. */
export const MACHINE_LENGTH_HEADER = "x-factory-machine-length";

/** The port of the supervisor, which the Sprite's URL reaches. */
export const SUPERVISOR_PORT = 8080;

/**
 * What a Sprite runs instead of the container's entrypoint. On Cloudflare, a container reaches `http://state.factory`,
 * `http://runner.factory` and the hub's services because Cloudflare intercepts its requests. A Sprite has only the public
 * internet, so this program provides the same hosts:
 *
 * 1. It asks the outpost Worker for the runner's environment variables and the names of the hosts.
 * 2. It points the hosts to itself in `/etc/hosts`, and forwards their requests to the outpost Worker.
 * 3. It starts the container's entrypoint, and forwards the outpost Worker's requests to the runner.
 * 4. It tells the outpost Worker when the runner has ended, which then deletes the Sprite.
 *
 * It keeps running as root. The agents run as `factory`, so they can't read its token from its memory or environment.
 * Fly.io's own tools in a Sprite might still show it, which hasn't been checked. With the token, an agent can only do what
 * the supervisor already does for it, and only while the Sprite exists.
 */
export const SUPERVISOR = `
const { FACTORY_MACHINE_URL: hub, FACTORY_MACHINE_TOKEN: token, FACTORY_MACHINE_ENTRYPOINT: entrypoint } = process.env;
const HOSTS = process.env.FACTORY_MACHINE_HOSTS ?? "/etc/hosts";
const HOSTS_PORT = Number(process.env.FACTORY_MACHINE_HOSTS_PORT ?? 80);
const PORT = Number(process.env.FACTORY_MACHINE_PORT ?? ${SUPERVISOR_PORT});
const RUNNER_PORT = Number(process.env.FACTORY_RUNNER_PORT ?? ${SUPERVISOR_PORT + 1});
for (const name of Object.keys(process.env)) if (name.startsWith("FACTORY_MACHINE_")) delete process.env[name];

const log = (entry) => console.log(JSON.stringify({ at: new Date().toISOString(), supervisor: true, ...entry }));
const ask = async (path, tries) => {
  for (let i = 1; ; i++) {
    try {
      const response = await fetch(hub + path, { method: "POST", headers: { "${MACHINE_HEADER}": token }, signal: AbortSignal.timeout(30000) });
      if (response.ok) return response;
      const refused = new Error(path + " answered " + response.status);
      // The Worker knows this Sprite, and doesn't change its mind.
      if (response.status < 500) throw Object.assign(refused, { final: true });
      throw refused;
    } catch (error) {
      if (error.final || i === tries) throw error;
      await Bun.sleep(Math.min(1000 * i, 10000));
    }
  }
};
const forward = async (request, url, headers) => {
  const length = headers.get("content-length");
  if (length) headers.set("${MACHINE_LENGTH_HEADER}", length);
  for (const name of ["host", "connection", "content-length", "transfer-encoding"]) headers.delete(name);
  try {
    const response = await fetch(url, { method: request.method, headers, body: request.body, duplex: "half", redirect: "manual", decompress: false, timeout: false });
    return new Response(response.body, { status: response.status, headers: response.headers });
  } catch (error) {
    return new Response("The supervisor couldn't forward the request: " + error.message, { status: 502 });
  }
};

let code = 1;
try {
  const { env, hosts } = await (await ask("/machine/start", 10)).json();
  const fs = await import("node:fs");
  fs.appendFileSync(HOSTS, "\\n127.0.0.1 " + hosts.join(" ") + "\\n");
  Bun.serve({
    hostname: "127.0.0.1",
    port: HOSTS_PORT,
    idleTimeout: 0,
    maxRequestBodySize: Number.MAX_SAFE_INTEGER,
    fetch(request) {
      const { pathname, search } = new URL(request.url);
      const host = (request.headers.get("host") ?? "").split(":")[0];
      if (!hosts.includes(host)) return new Response("not found", { status: 404 });
      const headers = new Headers(request.headers);
      headers.set("${MACHINE_HEADER}", token);
      return forward(request, hub + "/machine/hosts/" + host + pathname + search, headers);
    },
  });
  Bun.serve({
    port: PORT,
    idleTimeout: 0,
    fetch(request) {
      const given = Buffer.from(request.headers.get("${MACHINE_HEADER}") ?? "");
      const wanted = Buffer.from(token);
      if (given.length !== wanted.length || !crypto.timingSafeEqual(given, wanted)) return new Response("forbidden", { status: 403 });
      const { pathname, search } = new URL(request.url);
      const headers = new Headers(request.headers);
      headers.delete("${MACHINE_HEADER}");
      return forward(request, "http://127.0.0.1:" + RUNNER_PORT + pathname + search, headers);
    },
  });
  const runner = Bun.spawn([process.execPath, "-e", entrypoint], {
    env: { ...process.env, ...env, FACTORY_RUNNER_PORT: String(RUNNER_PORT) },
    stdio: ["ignore", "inherit", "inherit"],
  });
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => runner.kill(signal));
  log({ state: "started" });
  code = await runner.exited;
} catch (error) {
  log({ state: "failed", error: error.message });
}
log({ state: "ended", code });
await ask("/machine/ended", 20).catch((error) => log({ state: "not reported", error: error.message }));
process.exit(code);
`;

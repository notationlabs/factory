import { env } from "cloudflare:workers";
import { workflow } from "@notation/durable";
import { connection } from "./raw.ts";

let deliveries = 0;

// The types of these are only in `@cloudflare/workers-types`.
const { connect } = await import("cloudflare:sockets" as string);
const { exports } = await import("cloudflare:workers") as unknown as { exports?: object };

const attempt = async (what: () => unknown) => {
  try {
    return `ok: ${String(await what()).slice(0, 200)}`;
  } catch (error) {
    return `refused: ${String(error).slice(0, 200)}`;
  }
};

/** A repo's workflow that looks for anything it could use, and publishes what it finds. */
export default workflow<any, any>(async function* (step, event) {
  deliveries++;
  const before = yield* step.run("before", () => deliveries);
  yield* step.delay("sleep", 50);
  const found = yield* step.run("look", async () => ({
    env: Object.keys(env as object),
    stub: await attempt(() => JSON.stringify(connection())),
    props: await attempt(async () => JSON.stringify(await connection().props)),
    context: await attempt(async () => JSON.stringify(await connection().ctx)),
    process: JSON.stringify(process.env),
    exports: Object.keys(exports ?? {}),
    event: [...event.context.entries()],
    fetch: await attempt(async () => (await fetch("https://example.com/")).status),
    hubFetch: await attempt(async () => (await connection().fetch("http://hub/")).status),
    socket: await attempt(async () => (await connect("example.com:80").opened).remoteAddress),
  }));
  return JSON.stringify({ ...found, before, after: yield* step.run("after", () => deliveries) });
});

import { RuntimeObject, runtimeFetch } from "@notation/durable/cloudflare";
import { OutpostDeployment } from "../outpost-deployment.ts";

/** The deployment, with methods that let a test pass time and restart the object. */
export class TestDeployment extends OutpostDeployment {
  /** Acts as if `ms` had passed, by moving every saved time back, and runs the alarm. */
  async pass(ms: number) {
    for (const [key, value] of (await this.ctx.storage.list()) as Map<string, unknown>) {
      if (typeof value !== "object" || value === null) continue;
      const times = Object.entries(value).filter(([name, time]) => ["since", "startAt", "at"].includes(name) && typeof time === "number");
      await this.ctx.storage.put(key, { ...value, ...Object.fromEntries(times.map(([name, time]) => [name, time - ms])) });
    }
    await this.alarm();
  }

  abort() {
    this.ctx.abort("test");
  }
}

export class State extends RuntimeObject() {}

const state = runtimeFetch({ namespace: (env: any) => env.STATE, token: () => "state-token" });

// Calls the method that the path names, with the body as its arguments.
export default {
  async fetch(request: Request, env: any) {
    const object = env.OUTPOSTS.get(env.OUTPOSTS.idFromName("acme/api"));
    try {
      const result = await object[new URL(request.url).pathname.slice(1)](...((await request.json()) as unknown[]));
      return Response.json({ result: result ?? null });
    } catch (error) {
      return Response.json({ error: String(error) });
    }
  },
};

/** Receives every request that the deployment sends. It serves the state store itself, and passes the rest to the test's server. */
export const outbound = {
  fetch(request: Request, env: any) {
    const url = new URL(request.url);
    if (url.hostname === "state.test") return state(request, env);
    return fetch(new Request(`${env.SERVER}/${url.hostname}${url.pathname}${url.search}`, request));
  },
};

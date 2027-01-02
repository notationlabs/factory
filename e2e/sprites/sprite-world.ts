import { WorkerEntrypoint } from "cloudflare:workers";

export { OutpostContainer, default } from "../../packages/cloudflare/workers/outpost.ts";

const state = new Map<string, string>();

/** The hub's deployer and its services, as an outpost Worker calls them. */
export class Hub extends WorkerEntrypoint {
  async verifyRun() {
    return true;
  }

  async credentials(runtimes: string[], repo: string, requested?: string[]) {
    return { SECRET: "s3cret", ASKED: JSON.stringify({ runtimes, repo, requested }) };
  }

  async sprites() {
    return { token: "fly-token", services: ["drafts"] };
  }

  async spriteImage(worker: string) {
    return { image: `registry.example/${worker}@sha256:1`, imageAuth: "bG9naW4=" };
  }

  async failedBuild() {
    return null;
  }

  async getState(_container: string, key: string) {
    return state.has(key) ? new Response(state.get(key)).body : null;
  }

  async putState(_container: string, key: string, body: ReadableStream | null, length: number) {
    const text = await new Response(body).text();
    if (text.length !== length) throw new Error(`The body has ${text.length} bytes instead of ${length}.`);
    state.set(key, text);
  }

  async fetch(request: Request) {
    return Response.json({ url: request.url, headers: Object.fromEntries(request.headers), body: await request.text() });
  }
}

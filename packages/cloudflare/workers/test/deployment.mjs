import { BuildWatch as Watch, ContainerProxy, OutpostDeployment as Deployment } from "./deployer.mjs";
export { ContainerProxy };

// The temporary Worker binds secrets directly. Production reads them through Secrets Store.
const bindings = (env) => ({
  ...env,
  OUTPOST_STATE_TOKEN: { get: async () => env.STATE_TOKEN },
  CLOUDFLARE_BUILDS_TOKEN: { get: async () => env.BUILDS_TOKEN },
  FACTORY_ROOT_KEY: { get: async () => env.ROOT },
});

export class OutpostDeployment extends Deployment {
  constructor(ctx, env) {
    super(ctx, bindings(env));
  }
}
const journal = Deployment.outboundByHost["builds.factory"];
OutpostDeployment.outboundByHost = {
  async "builds.factory"(request, env, ctx) {
    const operation = await request.clone().json();
    // Stop after the Git push. The retry has to find the commit and finish the handoff without another push.
    if (operation.op === "accept" && !await env.BUILDS.getByName("builds").canAccept()) {
      return new Response(null, { status: 503 });
    }
    const response = await journal(request, env, ctx);
    // Lose the pin response after the repo is durable and before any Worker is created.
    if (!env.LEGACY_HASH && operation.op === "pin" && operation.creating === "worker") return new Response(null, { status: 503 });
    return response;
  },
};

export class BuildWatch extends Watch {
  constructor(ctx, env) {
    super(ctx, bindings(env));
  }

  canAccept() {
    return this.ctx.storage.get("source:test-resumed");
  }

  resumeTest() {
    return this.ctx.storage.put("source:test-resumed", true);
  }
}

export default {
  async fetch(request, env) {
    if (request.headers.get("authorization") !== "Bearer " + env.CONTROL) return new Response(null, { status: 401 });
    const deployment = env.DEPLOYMENTS.getByName("outposts");
    const watch = env.BUILDS.getByName("builds");
    const repo = env.REPO;
    try {
      switch (new URL(request.url).pathname) {
        case "/ready":
          return Response.json(Boolean(await env.FACTORY_KV.get(env.OUTPOST_SETTINGS_KEY)));
        case "/private":
          return deployment.fetch("http://deployer/deployment", { method: "POST" });
        case "/receipt":
          return Response.json(await watch.journal({ op: "read", worker: env.WORKER }));
        case "/seed":
          if (!env.LEGACY_HASH) return new Response(null, { status: 404 });
          await env.FACTORY_KV.put("outpost-source/" + env.WORKER, env.LEGACY_HASH);
          await env.FACTORY_KV.put("outpost-workers/" + repo, JSON.stringify({ dev: env.WORKER }));
          return Response.json(true);
        case "/adopt":
          return Response.json(await deployment.step({ action: "adopt", prefix: env.PREFIX }));
        case "/resume":
          await watch.resumeTest();
          return Response.json(true);
        case "/repos":
          return Response.json(await deployment.repos());
        case "/clear":
        case "/apply":
          return Response.json(await deployment.apply({
            repo, remove: false, ref: "test", files: {}, executables: [],
            outpost: { containers: new URL(request.url).pathname === "/clear" ? {} : { dev: { runtimes: [], instanceType: "basic" } } },
          }));
        case "/remove":
          return Response.json(await deployment.apply({ repo, remove: true }));
        default:
          return new Response(null, { status: 404 });
      }
    } catch (error) {
      return new Response(error.message, { status: 500 });
    }
  },
};

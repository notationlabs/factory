import { BuildWatch as Watch, ContainerProxy, OutpostDeployment as Deployment } from "./deployer.mjs";
export { ContainerProxy };

// The test Worker binds short-lived secrets directly. Production reads them through Secrets Store.
const bindings = (env) => ({
  ...env,
  OUTPOST_STATE_TOKEN: { get: async () => env.STATE_TOKEN },
  CLOUDFLARE_BUILDS_TOKEN: { get: async () => env.BUILDS_TOKEN },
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
    const response = await journal(request, env, ctx);
    // Lose the pin response after the repo is durable and before any Worker is created.
    if (operation.op === "pin" && operation.creating === "worker") return new Response(null, { status: 503 });
    return response;
  },
};

export class BuildWatch extends Watch {
  constructor(ctx, env) {
    super(ctx, bindings(env));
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
        case "/apply":
          return Response.json(await deployment.apply({
            repo, remove: false, ref: "test", files: {}, executables: [],
            outpost: { containers: { dev: { runtimes: [], instanceType: "basic" } } },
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

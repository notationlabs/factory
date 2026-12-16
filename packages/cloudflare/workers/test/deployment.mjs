import Deployer, { BuildWatch as Watch, ContainerProxy, OutpostDeployment as Deployment } from "./deployer.mjs";
export { ContainerProxy };

// The temporary Worker binds secrets directly. Production reads them through Secrets Store.
const bindings = (env) => ({
  ...env,
  OUTPOST_STATE_TOKEN: { get: async () => env.STATE_TOKEN },
  CLOUDFLARE_BUILDS_TOKEN: { get: async () => env.BUILDS_TOKEN },
  FACTORY_ROOT_KEY: { get: async () => env.ROOT },
  FACTORY_SYNC_KEY: { get: async () => env.CONTROL },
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
    const watch = env.BUILDS.getByName("builds");
    if (operation.op === "accept" && await watch.interruption() === "after-push") {
      return new Response(null, { status: 503 });
    }
    return journal(request, env, ctx);
  },
};

export class BuildWatch extends Watch {
  constructor(ctx, env) {
    super(ctx, bindings(env));
  }

  interruption() {
    return this.ctx.storage.get("source:test-interruption");
  }

  interruptAt(point) {
    return this.ctx.storage.put("source:test-interruption", point);
  }
}

export default class TestDeployer extends Deployer {
  constructor(ctx, env) {
    super(ctx, bindings(env));
  }

  async fetch(request) {
    const env = this.env;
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
        case "/after-push":
        case "/resume":
          await watch.interruptAt(new URL(request.url).pathname.slice(1));
          return Response.json(true);
        case "/repos":
          return Response.json(await deployment.repos());
        case "/clear":
        case "/apply": {
          const result = await deployment.apply({
            repo, remove: false, ref: "test", files: {}, executables: [],
            outpost: { containers: new URL(request.url).pathname === "/clear" ? {} : { dev: { runtimes: [], instanceType: "basic" } } },
          });
          return "error" in result ? new Response(result.error, { status: 422 }) : Response.json(result);
        }
        case "/remove":
          return Response.json(await deployment.apply({ repo, remove: true }));
        default:
          return new Response(null, { status: 404 });
      }
    } catch (error) {
      return new Response(error.message, { status: 500 });
    }
  }
}

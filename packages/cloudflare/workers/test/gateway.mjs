import { WorkerEntrypoint } from "cloudflare:workers";

export class ServiceGateway extends WorkerEntrypoint {}

export default {
  fetch(request, env) {
    if (request.headers.get("authorization") !== "Bearer " + env.CONTROL) return new Response(null, { status: 401 });
    if (request.method !== "POST") return new Response(null, { status: 405 });
    return env.DEPLOYER.fetch("https://private" + new URL(request.url).pathname, {
      method: "POST", headers: { authorization: "Bearer " + env.CONTROL },
    });
  },
};

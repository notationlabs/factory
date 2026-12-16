import { approveBuild } from "../approve-build.ts";
import { WorkerEntrypoint } from "cloudflare:workers";
import { verifyBuildReport } from "../../../factory/router/run.ts";

export class ServiceGateway extends WorkerEntrypoint {}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/_factory/publish" && request.method === "POST") return approveBuild(request, env.DEPLOYER);
    if (path === "/builds" && request.method === "POST") {
      const { report, signature } = await request.json();
      if (report?.repo !== env.REPO || !signature || !await verifyBuildReport(env.ROOT, report, signature)) {
        return new Response(null, { status: 401 });
      }
      if (report.state !== "queued" && report.state !== "in_progress") await env.FACTORY_KV.put("terminal", JSON.stringify(report));
      return new Response("ok");
    }
    if (request.headers.get("authorization") !== "Bearer " + env.CONTROL) return new Response(null, { status: 401 });
    if (request.method !== "POST") return new Response(null, { status: 405 });
    if (path === "/report") return Response.json(await env.FACTORY_KV.get("terminal", "json"));
    return env.DEPLOYER.fetch("https://private" + path, {
      method: "POST", headers: { authorization: "Bearer " + env.CONTROL },
    });
  },
};

import type { Claim } from "../lib/deployment/protocol.ts";
import type { RouterEnv } from "./router-store.ts";

export const approveBuild = async (request: Request, deployer: Pick<NonNullable<RouterEnv["FACTORY_DEPLOYER"]>, "approveBuild">) => {
  const authorization = request.headers.get("authorization");
  const claim = await request.json().catch(() => null) as Claim | null;
  if (!authorization || !claim || !/^[a-z0-9-]{1,63}$/.test(claim.worker) || !/^factory-[0-9a-f]{32}$/.test(claim.owner) ||
    !/^[a-f0-9]{40}$/.test(claim.commit) || !/^[a-f0-9-]{32,36}$/.test(claim.uuid)) return new Response(null, { status: 403 });
  const tag = await deployer.approveBuild(claim, authorization);
  if (tag === "pending") return new Response(null, { status: 425 });
  return tag ? new Response(tag) : new Response(null, { status: 403 });
};

import * as v from "valibot";
import type { RouterEnv } from "./router-store.ts";

const claimSchema = v.object({
  worker: v.pipe(v.string(), v.regex(/^[a-z0-9-]{1,63}$/)),
  owner: v.pipe(v.string(), v.regex(/^factory-[0-9a-f]{32}$/)),
  commit: v.pipe(v.string(), v.regex(/^[a-f0-9]{40}$/)),
  uuid: v.union([v.pipe(v.string(), v.uuid()), v.pipe(v.string(), v.regex(/^[a-f0-9]{32}$/))]),
});

export const approveBuild = async (request: Request, deployer: Pick<NonNullable<RouterEnv["FACTORY_DEPLOYER"]>, "approveBuild">) => {
  const authorization = request.headers.get("authorization");
  const claim = v.safeParse(claimSchema, await request.json().catch(() => null));
  if (!authorization || !claim.success) return new Response(null, { status: 403 });
  const tag = await deployer.approveBuild(claim.output, authorization);
  if (tag === "pending") return new Response(null, { status: 425 });
  return tag ? new Response(tag) : new Response(null, { status: 403 });
};

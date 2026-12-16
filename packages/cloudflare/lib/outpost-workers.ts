import { hmacHex, timingSafeEqual } from "@notation/factory/router";

export const lifecyclePath = "/_factory/outposts";
export type Lifecycle = { action: "adopt" | "destroy"; prefix: string; at: number };
export type LifecycleRequest = Lifecycle & { signature: string };

export const signLifecycle = (key: string, origin: string, { action, prefix, at }: Lifecycle) =>
  hmacHex(key, JSON.stringify(["outposts", origin, action, prefix, at]));

export const verifyLifecycle = async (key: string, origin: string, request: LifecycleRequest) =>
  (request.action === "adopt" || request.action === "destroy") && typeof request.signature === "string" &&
  typeof request.prefix === "string" && Number.isSafeInteger(request.at) && Math.abs(Date.now() - request.at) <= 300_000 &&
  timingSafeEqual(request.signature, await signLifecycle(key, origin, request));

export const runLifecycle = async (url: string, key: string, prefix: string, action: Lifecycle["action"]) => {
  const target = new URL(lifecyclePath, url);
  for (;;) {
    const request = { action, prefix, at: Date.now() };
    const response = await fetch(target, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...request, signature: await signLifecycle(key, target.origin, request) }),
    });
    if (!response.ok) {
      throw new Error(`Could not ${action} the hub's outposts (${response.status}). ${(await response.text()).slice(0, 500)}`);
    }
    const result = await response.json() as { done: boolean; repo?: string };
    if (result.done === true) return;
    if (result.done !== false || !result.repo) throw new Error("Invalid outpost lifecycle response.");
  }
};

import { hmacHex, timingSafeEqual } from "@notation/factory/router";

export const lifecyclePath = "/_factory/outposts";
export type Lifecycle = { prefix: string; at: number; action: "adopt" | "destroy" };
export type LifecycleRequest = Lifecycle & { signature: string };

export const signLifecycle = (key: string, origin: string, command: Lifecycle) =>
  hmacHex(key, JSON.stringify(["outposts", origin, command.action, command.prefix, command.at]));

export const verifyLifecycle = async (key: string, origin: string, request: LifecycleRequest) =>
  (request.action === "adopt" || request.action === "destroy") &&
  typeof request.signature === "string" &&
  typeof request.prefix === "string" && Number.isSafeInteger(request.at) && Math.abs(Date.now() - request.at) <= 300_000 &&
  timingSafeEqual(request.signature, await signLifecycle(key, origin, request));

export const runLifecycle = async (url: string, key: string, prefix: string, action: Lifecycle["action"]) => {
  const target = new URL(lifecyclePath, url);
  for (;;) {
    const request: Lifecycle = { action, prefix, at: Date.now() };
    const response = await fetch(target, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...request, signature: await signLifecycle(key, target.origin, request) }),
    });
    if (!response.ok) {
      throw new Error(`Could not ${request.action} the hub's outposts (${response.status}). ${(await response.text()).slice(0, 500)}`);
    }
    const result = await response.json() as { done: boolean; repo?: string };
    if (result.done === true) return;
    if (result.done !== false || !result.repo) throw new Error("Invalid outpost lifecycle response.");
  }
};

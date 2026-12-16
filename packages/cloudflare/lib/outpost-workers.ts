import { hmacHex, timingSafeEqual } from "@notation/factory/router";
import type { Repair } from "./deployment/protocol.ts";

export const lifecyclePath = "/_factory/outposts";
export type Lifecycle = { prefix: string; at: number } & (
  | { action: "adopt" | "destroy" }
  | { action: "repair"; repair: Repair }
);
export type LifecycleRequest = Lifecycle & { signature: string };

export const signLifecycle = (key: string, origin: string, command: Lifecycle) => {
  const fields: unknown[] = ["outposts", origin, command.action, command.prefix, command.at];
  if (command.action === "repair") fields.push(command.repair);
  return hmacHex(key, JSON.stringify(fields));
};

export const verifyLifecycle = async (key: string, origin: string, request: LifecycleRequest) =>
  (request.action === "adopt" || request.action === "destroy" || (request.action === "repair" && !!request.repair)) &&
  typeof request.signature === "string" &&
  typeof request.prefix === "string" && Number.isSafeInteger(request.at) && Math.abs(Date.now() - request.at) <= 300_000 &&
  timingSafeEqual(request.signature, await signLifecycle(key, origin, request));

export const runLifecycle = async (url: string, key: string, prefix: string, operation: "adopt" | "destroy" | Repair) => {
  const target = new URL(lifecyclePath, url);
  for (;;) {
    const request: Lifecycle = typeof operation === "string" ? { action: operation, prefix, at: Date.now() } :
      { action: "repair", repair: operation, prefix, at: Date.now() };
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
    if (request.action === "repair" || result.done !== false || !result.repo) throw new Error("Invalid outpost lifecycle response.");
  }
};

export const repairOutpost = (url: string, key: string, prefix: string, repair: Repair) =>
  runLifecycle(url, key, prefix, repair);

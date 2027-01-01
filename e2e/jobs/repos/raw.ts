import { DELIVERY_PROTOCOL } from "@notation/durable/cloudflare";
import { durableValueCodec } from "@notation/durable/runtime";

/** The connection of the delivery that runs. Each delivery has a new isolate, so there is only one. */
export const connection = () => (globalThis as any).connection;
/** The lease of the same delivery. */
export const ownLease = (): { executionId: string; token: number } => (globalThis as any).lease;

/** Speaks to the instance without the engine. The connection ignores `lease` and uses the one of its own delivery. */
export const rawCall = async (lease: { executionId: string; token: number }, name: string, ...args: unknown[]) => {
  const [client, method] = name.split(".");
  const { canonical } = durableValueCodec.encode(args) as { canonical: string };
  const reply = await connection().durableDeliveryCall({ expiresAt: Date.now() + 60_000, protocol: DELIVERY_PROTOCOL, ...lease }, client, method, canonical);
  if (!reply.ok) throw new Error(reply.error);
  return (durableValueCodec.decode(reply.value) as { value: any }).value;
};

/** What became of an attempt, as a short text. */
export const outcomeOf = async (what: () => unknown) => {
  try {
    return `ok ${JSON.stringify(await what()) ?? ""}`.slice(0, 300);
  } catch (error) {
    return `refused ${String((error as Error).message)}`.slice(0, 300);
  }
};

/** Calls a method that the connection may or may not have. */
export const method = (name: string, ...args: unknown[]) => outcomeOf(() => connection()[name](...args));

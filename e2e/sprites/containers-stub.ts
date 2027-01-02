import { DurableObject } from "cloudflare:workers";

/** A task's delay in the test, for each second that the Worker asks for. */
const MS_PER_SECOND = 10;

/** `Container` of `@cloudflare/containers` without a container, since workerd has none here. It only has `schedule`, which runs one task at a time. */
export class Container<Env = unknown> extends DurableObject<Env> {
  async schedule(seconds: number, callback: string, payload?: unknown) {
    await this.ctx.storage.put(`task/${crypto.randomUUID()}`, { at: Date.now() + seconds * MS_PER_SECOND, callback, payload });
    await this.#next();
  }

  /** Cloudflare never has room here. */
  async startAndWaitForPorts() {
    throw new Error("There is no container instance that can be provided to this durable object");
  }

  async #next() {
    const tasks = [...((await this.ctx.storage.list({ prefix: "task/" })) as Map<string, { at: number }>).values()];
    if (tasks.length) await this.ctx.storage.setAlarm(Math.min(...tasks.map(({ at }) => at)));
  }

  async alarm() {
    const tasks = (await this.ctx.storage.list({ prefix: "task/" })) as Map<string, { at: number; callback: string; payload: unknown }>;
    for (const [key, { at, callback, payload }] of tasks) {
      if (at > Date.now()) continue;
      await this.ctx.storage.delete(key);
      await (this as unknown as Record<string, (payload: unknown) => Promise<void>>)[callback]!(payload);
    }
    await this.#next();
  }
}

export class ContainerProxy {}

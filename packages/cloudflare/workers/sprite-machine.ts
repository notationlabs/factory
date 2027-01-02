import { timingSafeEqual } from "@notation/factory/router";
import { spritesApi, SpritesApiError } from "../lib/sprites-api.ts";
import { MACHINE_HEADER, SUPERVISOR, SUPERVISOR_PORT } from "./sprite-supervisor.ts";

/** The size of a container's Sprite, in Fly.io's units. */
export type SpriteSize = { cpus: number; memoryGb: number; diskGb: number };

/** What the deployer gives an outpost Worker to use Sprites. The hub has no `token` if none of its containers are Sprites. */
export type SpriteAccess = { token?: string; services: string[] };

/** The image of a new Sprite, and the login for its registry. */
export type SpriteImage = { image: string; imageAuth: string };

/** The credentials that a runner gets when it starts. They are looked up at that time, and not saved with the Sprite. */
export type RunnerCredentials = { runtimes: string[]; repo: string; secrets?: string[]; job: boolean };

/** The Sprite that an instance has now, which its Durable Object saves before it asks for the Sprite. */
type Saved = {
  name: string;
  token: string;
  url?: string;
  credentials: RunnerCredentials;
  /** Set once the runner has answered. Its credentials can't be read again after that. */
  ready?: boolean;
  /** When the runner was last seen with work, or was started. */
  activeAt: number;
  /** When the runner last answered, or was started. */
  seenAt: number;
};

const KEY = "sprite";

/**
 * How long a Sprite stays awake without a request. `check` makes a request every minute, so this only matters when the
 * outpost Worker has stopped checking. The Sprite then goes to sleep, and costs nothing.
 */
const IDLE_TIMEOUT_MS = 15 * 60 * 1000;

/** How long a runner may go without an answer before its Sprite is deleted. */
const UNREACHABLE_MS = 5 * 60 * 1000;

const POLL_MS = 1000;
const REQUEST_TIMEOUT_MS = 10 * 1000;

/** Fly.io has no room for another Sprite now: too many run, or too many were created in the last minute. */
export class SpriteCapacityError extends Error {}

/** The codes with which Fly.io says that it has no room. The Free plan's limit has the status 402, and the others have 429. */
const CAPACITY_CODES = ["rate_limited", "org_limit_exceeded", "free_plan_limit"];

const isFull = (error: SpritesApiError) => error.status === 429 || CAPACITY_CODES.includes(error.code ?? "");

const isRefused = (error: unknown) => error instanceof SpritesApiError && error.status === 401;

type Options = {
  storage: { get(key: string): Promise<unknown>; put(key: string, value: unknown): Promise<unknown>; delete(key: string): Promise<unknown> };
  access: () => Promise<SpriteAccess>;
  /** Asked only for a new Sprite, since it takes calls to Cloudflare's API, which limits them. */
  image: () => Promise<SpriteImage>;
  /** Counts the instance as running before it gets a new Sprite. Throws a `SpriteCapacityError` if too many run. */
  takePlace: () => Promise<void>;
  /** The instance's Sprite is gone. Called while the instance still has its record, so that it can't undo a later `takePlace`. */
  leavePlace: () => Promise<void>;
  /** The Durable Object's ID, which the Sprite names in its requests. */
  id: string;
  entrypoint: string;
  /** Needed to start a Sprite. An instance whose container no longer runs on Fly.io has none. */
  size?: SpriteSize;
  sleepAfterMs: number;
  send?: typeof fetch;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
};

/** Runs the container of one outpost instance as a Fly.io Sprite. The Sprite is deleted when the instance stops, since its state is in the hub's store. */
export class SpriteMachine {
  readonly #options: Required<Omit<Options, "size">> & Pick<Options, "size">;

  constructor(options: Options) {
    this.#options = {
      send: (...args) => fetch(...args),
      now: Date.now,
      wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      ...options,
    };
  }

  async #saved() {
    return (await this.#options.storage.get(KEY)) as Saved | undefined;
  }

  async #token() {
    const { token } = await this.#options.access();
    if (!token) throw new Error("The hub has no Fly.io token for Sprites. Deploy the hub, and then this repo again.");
    return token;
  }

  async #api() {
    return spritesApi(await this.#token(), this.#options.send);
  }

  /** Whether the hub still has a token to manage the Sprite with. */
  async manageable() {
    return Boolean((await this.#options.access()).token);
  }

  /** Drops the record of the Sprite without deleting the Sprite. */
  async forget() {
    await this.#options.leavePlace();
    await this.#options.storage.delete(KEY);
  }

  async running() {
    return Boolean(await this.#saved());
  }

  /**
   * Starts a Sprite if the instance has none, and resolves to true once its runner answers. `origin` is the outpost
   * Worker's own URL. Rejects with a `SpriteCapacityError` if there is no room for it. A Sprite that didn't start is
   * deleted. If the container no longer runs on Fly.io, it only uses the Sprite that the instance has, and resolves to
   * false if that one can't be used.
   */
  async start(origin: string, credentials: RunnerCredentials, timeoutMs: number): Promise<boolean> {
    const { storage, now, wait, size } = this.#options;
    const deadline = now() + timeoutMs;
    const existing = await this.#saved();
    if (existing?.ready) {
      try {
        if (await this.#answers(existing)) return true;
        await this.stop();
      } catch (error) {
        if (!(await this.#abandon(error))) throw error;
      }
    }
    const starting = existing?.ready ? undefined : existing;
    if (!size && !starting) return false;
    if (size) await this.#options.takePlace();
    const saved: Saved = starting ?? {
      name: `factory-${crypto.randomUUID()}`,
      token: `${crypto.randomUUID()}${crypto.randomUUID()}`,
      credentials,
      activeAt: now(),
      seenAt: now(),
    };
    await storage.put(KEY, saved);
    try {
      if (size) await this.#create(saved, size, origin, Math.max(1, deadline - now()));
      for (;;) {
        if (!saved.url) await this.#locate(saved);
        const answered = await this.#status(saved);
        if (!(await this.#saved())) throw new Error("The runner ended before it was ready.");
        if (answered) break;
        if (now() >= deadline) throw new Error(`The runner in the Sprite ${saved.name} wasn't ready after ${timeoutMs / 60_000} minutes.`);
        await wait(POLL_MS);
      }
      await storage.put(KEY, { ...saved, ready: true, activeAt: now(), seenAt: now() } satisfies Saved);
      return true;
    } catch (error) {
      const stopped = await this.stop().then(
        () => true,
        (failed: unknown) => {
          console.error(JSON.stringify({ sprite: saved.name, delete: String(failed) }));
          return this.#abandon(failed);
        },
      );
      if (!size && stopped) return false;
      throw error;
    }
  }

  /**
   * Forgets the Sprite if `error` is a refused token and the container no longer runs on Fly.io, since nobody has a reason
   * to replace that token. Resolves to whether it did.
   */
  async #abandon(error: unknown) {
    if (this.#options.size || !isRefused(error)) return false;
    await this.forget();
    return true;
  }

  /**
   * Waits for a Sprite that was ready before, which can have another run. Resolves to false once Fly.io says that it's
   * gone, its runner has ended, or it hasn't answered for `UNREACHABLE_MS`.
   */
  async #answers(saved: Saved) {
    const { storage, now, wait } = this.#options;
    const api = await this.#api();
    for (const since = now(); now() - since < UNREACHABLE_MS; await wait(5 * POLL_MS)) {
      const status = await this.#status(saved);
      if (!(await this.#saved())) return false;
      if (status) {
        // No check runs while this waits, so the next one must not count from before it.
        await storage.put(KEY, { ...saved, seenAt: now(), activeAt: now() } satisfies Saved);
        return true;
      }
      try {
        if (!(await api.get(saved.name))) return false;
      } catch (error) {
        if (isRefused(error)) throw error;
        // Fly.io can fail to answer too, which says nothing about the Sprite.
      }
    }
    return false;
  }

  async #create(saved: Saved, size: SpriteSize, origin: string, timeoutMs: number) {
    const { entrypoint, send } = this.#options;
    const [token, { image, imageAuth }] = await Promise.all([this.#token(), this.#options.image()]);
    const api = spritesApi(token, send);
    try {
      await api.create(
        {
          name: saved.name,
          config: {
            image_url: image,
            image_auth: imageAuth,
            init: "none",
            max_cpus: size.cpus,
            max_ram_gb: size.memoryGb,
            max_disk_gb: size.diskGb,
            ephemeral_disk: true,
            idle_timeout_ms: IDLE_TIMEOUT_MS,
          },
          services: {
            http: {
              endpoint: { port: SUPERVISOR_PORT, protocol: "http" },
              process: {
                argv: ["bun", "-e", SUPERVISOR],
                env: {
                  FACTORY_MACHINE_URL: origin,
                  FACTORY_MACHINE_TOKEN: `${this.#options.id}.${saved.token}`,
                  FACTORY_MACHINE_ENTRYPOINT: entrypoint,
                },
              },
              // A second start would be a new runner without the run that the first one had.
              restart: "never",
              // The runner saves its work when it's stopped. This is the longest that Fly.io waits.
              stop_grace_ms: 20_000,
              desired_state: "running",
            },
          },
        },
        AbortSignal.timeout(timeoutMs),
      );
    } catch (error) {
      if (error instanceof SpritesApiError && isFull(error)) throw new SpriteCapacityError(error.message);
      // The object can restart after it asked for the Sprite. The name is random, so the Sprite is this instance's own.
      if (!(error instanceof SpritesApiError && error.code === "already_exists")) throw error;
    }
  }

  /** Looks up the Sprite's URL. Leaves it out if Fly.io doesn't answer now. */
  async #locate(saved: Saved) {
    const api = await this.#api();
    const sprite = await api.get(saved.name).catch((error: unknown) => {
      if (isRefused(error)) throw error;
      return "unknown" as const;
    });
    if (sprite === "unknown") return;
    if (!sprite) throw new Error(`The Sprite ${saved.name} disappeared while it started.`);
    saved.url = sprite.url;
    // The runner can already have ended, which removed the record.
    if (await this.#saved()) await this.#options.storage.put(KEY, saved);
  }

  /** The runner's answer to `GET /status`, or undefined if it doesn't answer. Throws if there is no token to ask with. */
  async #status(saved: Saved) {
    if (!saved.url) return undefined;
    const token = await this.#token();
    try {
      const response = await this.#request(saved, token, "/status", { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (!response.ok) {
        await response.body?.cancel();
        return undefined;
      }
      return (await response.json()) as { active: number; leases?: number };
    } catch {
      return undefined;
    }
  }

  #request(saved: Saved, token: string, path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    // A Sprite's URL is private. Fly.io removes its own tokens from a request before the Sprite gets it:
    // https://docs.fly.io/sprites/concepts/services.md
    headers.set("authorization", `Bearer ${token}`);
    headers.set(MACHINE_HEADER, `${this.#options.id}.${saved.token}`);
    return this.#options.send(new URL(path, saved.url).href, { ...init, headers });
  }

  /** Sends a request to the runner. Only the path of `url` counts. */
  async fetch(url: string, init?: RequestInit) {
    const saved = await this.#saved();
    if (!saved?.url) throw new Error("The instance has no Sprite.");
    return this.#request(saved, await this.#token(), new URL(url).pathname, init);
  }

  /** Deletes the instance's Sprite. If that fails, the instance still has it, so that the next check can try again. */
  async stop() {
    const saved = await this.#saved();
    if (!saved) return;
    await (await this.#api()).delete(saved.name);
    if ((await this.#saved())?.name !== saved.name) return;
    await this.#options.leavePlace();
    await this.#options.storage.delete(KEY);
  }

  /** Whether `token` belongs to the Sprite that the instance has now. */
  async allows(token: string) {
    const saved = await this.#saved();
    return Boolean(saved) && timingSafeEqual(token, saved!.token);
  }

  /** What the Sprite's runner starts with, or undefined once it has started. */
  async startCredentials() {
    const saved = await this.#saved();
    return saved && !saved.ready ? saved.credentials : undefined;
  }

  /**
   * Deletes the Sprite if its runner has had no work for `sleepAfterMs`, or hasn't answered for `UNREACHABLE_MS`. Its
   * request to the runner also keeps the Sprite awake. Resolves to whether the instance still has a Sprite.
   */
  async check() {
    const { storage, now, sleepAfterMs } = this.#options;
    const saved = await this.#saved();
    if (!saved) return false;
    const status = await this.#status(saved);
    // The runner can have ended during the request.
    if ((await this.#saved())?.name !== saved.name) return this.running();
    const seenAt = status ? now() : saved.seenAt;
    const activeAt = status && (status.active > 0 || (status.leases ?? 0) > 0) ? now() : saved.activeAt;
    if (now() - seenAt >= UNREACHABLE_MS || (status && now() - activeAt >= sleepAfterMs)) {
      try {
        await this.stop();
      } catch (error) {
        if (!(await this.#abandon(error))) throw error;
      }
      return false;
    }
    await storage.put(KEY, { ...saved, seenAt, activeAt } satisfies Saved);
    return true;
  }
}

const SIZES: Record<string, SpriteSize> = {
  lite: { cpus: 1, memoryGb: 0.25, diskGb: 2 },
  basic: { cpus: 1, memoryGb: 1, diskGb: 4 },
  "standard-1": { cpus: 1, memoryGb: 4, diskGb: 8 },
  "standard-2": { cpus: 1, memoryGb: 6, diskGb: 12 },
  "standard-3": { cpus: 2, memoryGb: 8, diskGb: 16 },
  "standard-4": { cpus: 4, memoryGb: 12, diskGb: 20 },
};

/**
 * The Sprite that is at least as large as a Cloudflare instance type. Sprites have whole CPUs. Throws for a size that
 * Sprites don't have: https://docs.fly.io/sprites/sprites-2/overview.md#limits
 */
export const spriteSize = (type: string | { vcpu: number; memory_mib: number; disk_mb: number }): SpriteSize => {
  const size =
    typeof type === "string"
      ? SIZES[type]!
      : { cpus: Math.max(1, Math.ceil(type.vcpu)), memoryGb: type.memory_mib / 1024, diskGb: Math.ceil(type.disk_mb / 1000) };
  if (size.cpus > 16 || size.memoryGb > 32 || size.diskGb > 100) {
    throw new Error(`A Sprite has at most 16 vCPUs, 32 GiB of memory and 100 GB of disk, and the container asks for ${size.cpus}, ${size.memoryGb} and ${size.diskGb}.`);
  }
  return size;
};

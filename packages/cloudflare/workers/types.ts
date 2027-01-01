// The parts of the Workers runtime the hub's Workers use. The full types,
// @cloudflare/workers-types, replace Node's globals, which the rest of the
// repo type-checks against.

export type KVNamespace = {
  get(key: string, type: "json"): Promise<unknown>;
  get(key: string): Promise<string | null>;
  /** `expirationTtl` is in seconds, and at least 60. */
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options: { prefix: string; cursor?: string }): Promise<{
    keys: { name: string }[];
    list_complete: boolean;
    cursor?: string;
  }>;
};

/** A Durable Object namespace, whose stubs have the class's methods. */
export type DurableObjectNamespace<T> = {
  idFromName(name: string): unknown;
  get(id: unknown): T;
};

/** A service binding. */
export type Fetcher = { fetch(request: Request): Promise<Response> };

export type SecretsStoreSecret = { get(): Promise<string> };

export type R2Bucket = {
  get(key: string): Promise<{ body: ReadableStream } | null>;
  /** A stream must have a known length, such as a request's body with `content-length`. */
  put(key: string, value: ReadableStream | string | null): Promise<unknown>;
  /** At most 1,000 objects. */
  list(options: { prefix: string }): Promise<{ objects: { key: string }[] }>;
  delete(keys: string[]): Promise<void>;
};

type LoadedWorker = {
  getEntrypoint(): { fetch(request: Request): Promise<Response> };
};

/** The Worker Loader binding: runs code given at runtime in an isolate of its own. */
export type WorkerLoader = {
  get(
    id: string,
    code: () => {
      compatibilityDate: string;
      compatibilityFlags?: string[];
      mainModule: string;
      modules: Record<string, string | { js: string }>;
      /** `null` blocks the isolate's network access. */
      globalOutbound: null;
      env: Record<string, unknown>;
    },
  ): LoadedWorker;
};

const API = "https://api.sprites.dev/v1/sprites";

/** The version of the API that has Sprites 2. Without the header, a request gets the Sprites 1 API. */
const VERSION = "2026-12-01";

/** An error from the Sprites API. `status` is 200 for an operation that failed after its answer had started. */
export class SpritesApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** What Factory sets when it creates a Sprite. The API has more: https://api.sprites.dev/openapi.json?version=2026-12-01 */
export type NewSprite = {
  name: string;
  config: {
    image_url: string;
    /** The registry's `user:password` in base64. Fly.io uses it for the first pull and doesn't store it. */
    image_auth: string;
    init: "none";
    max_cpus: number;
    max_ram_gb: number;
    max_disk_gb: number;
    ephemeral_disk: true;
    idle_timeout_ms: number;
  };
  services: Record<
    string,
    {
      endpoint: { port: number; protocol: "http" };
      process: { argv: string[]; env: Record<string, string> };
      restart: "never";
      stop_grace_ms: number;
      desired_state: "running";
    }
  >;
};

type Problem = { type?: string; code?: string; message?: string; error?: string | { code?: string; message?: string } };

const problemOf = (value: Problem) => {
  const nested = typeof value.error === "object" ? value.error : undefined;
  return {
    code: nested?.code ?? value.code,
    message: nested?.message ?? value.message ?? (typeof value.error === "string" ? value.error : undefined),
  };
};

const parse = (line: string): Problem | undefined => {
  try {
    return JSON.parse(line) as Problem;
  } catch {
    return undefined;
  }
};

/** A client for the calls that Factory makes with the token of a Fly.io organization. */
export const spritesApi = (token: string, send: typeof fetch = fetch) => {
  const call = async (method: string, path: string, body?: unknown, signal?: AbortSignal) => {
    const response = await send(`${API}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "sprites-api-version": VERSION,
        accept: "application/json",
        ...(body !== undefined && { "content-type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      ...(signal && { signal }),
    });
    const text = await response.text();
    // Some operations stream a JSON object per line, and can report a failure in the last one after a status of 200.
    const last = parse(text) ?? parse(text.trim().split("\n").at(-1) ?? "");
    if (!response.ok || last?.type === "error") {
      if (response.status === 401) {
        throw new SpritesApiError(401, "Fly.io refused the hub's Sprites token, which has expired or was revoked. Deploy the hub with a new token.");
      }
      const { code, message } = last ? problemOf(last) : { code: undefined, message: undefined };
      const reason = [code, message].filter(Boolean).join(": ") || text.slice(0, 300);
      throw new SpritesApiError(response.status, `Fly.io answered ${method} ${path || "/"} with status ${response.status}: ${reason}`, code);
    }
    return last;
  };
  return {
    /** Resolves once the Sprite runs, which can take minutes for a new image. */
    create: async (sprite: NewSprite, signal?: AbortSignal) => {
      await call("POST", "", sprite, signal);
    },
    /** Resolves to undefined if there is no such Sprite. */
    get: async (name: string) => {
      try {
        return (await call("GET", `/${name}`)) as { url: string; status: string };
      } catch (error) {
        if (error instanceof SpritesApiError && error.status === 404) return undefined;
        throw error;
      }
    },
    /** Deletes the Sprite and its disk, if it exists. */
    delete: async (name: string) => {
      try {
        await call("DELETE", `/${name}`);
      } catch (error) {
        if (!(error instanceof SpritesApiError && error.status === 404)) throw error;
      }
    },
  };
};

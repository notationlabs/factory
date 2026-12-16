const API = "https://api.cloudflare.com/client/v4";

type Envelope<T> = {
  success: boolean;
  result: T;
  errors?: { code: number; message: string }[];
  result_info?: { page?: number; total_pages?: number; total_count?: number };
};

/** An error from the Cloudflare API, with the response's status. */
export class CloudflareApiError extends Error {
  readonly status: number;
  readonly method?: string;

  constructor(status: number, message: string, method?: string) {
    super(message);
    this.status = status;
    this.method = method;
  }
}

export const rejectedPost = (error: unknown) => error instanceof CloudflareApiError && error.method === "POST" &&
  [400, 401, 403, 404, 409, 422, 429].includes(error.status);

/**
 * Calls the Cloudflare API with `token`.
 * `path` is relative to `/client/v4`. A JSON `body` is sent as JSON, and a
 * `FormData` as a multipart form. Throws a `CloudflareApiError` for a status
 * other than 2xx.
 */
const request = async <T>(
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<Envelope<T> | undefined> => {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  let payload: BodyInit | undefined;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const response = await fetch(`${API}${path}`, { method, headers, body: payload, redirect: "error" });
  const text = await response.text();
  let envelope: Envelope<T> | undefined;
  try {
    envelope = text ? (JSON.parse(text) as Envelope<T>) : undefined;
  } catch {}
  if (!response.ok || envelope?.success === false) {
    const errors = envelope?.errors?.map((e) => `${e.code} ${e.message}`).join("; ") || response.statusText;
    throw new CloudflareApiError(response.status, `${method} ${path} failed with status ${response.status}: ${errors}`, method);
  }
  if (method === "GET" && (envelope?.success !== true || envelope.result == null)) {
    throw new CloudflareApiError(response.status, `Invalid Cloudflare response for ${path}.`);
  }
  return envelope;
};

export const cloudflare = async <T = unknown>(token: string, method: string, path: string, body?: unknown) =>
  (await request<T>(token, method, path, body))?.result as T;

/** An incomplete list can't establish that there are no other publishers. */
export const cloudflareList = async <T>(token: string, path: string, pageSize?: number) => {
  const items: T[] = [];
  for (let page = 1; ; page++) {
    const url = pageSize ? `${path}?per_page=${pageSize}&page=${page}` : path;
    const { result, result_info: info } = (await request<T[]>(token, "GET", url))!;
    if (!Array.isArray(result) || (info?.page !== undefined && info.page !== page)) {
      throw new Error(`Invalid Cloudflare list for ${path}.`);
    }
    items.push(...result);
    const more = (info?.total_pages ?? page) > page || (info?.total_count ?? items.length) > items.length;
    if (!more) return items;
    if (!pageSize || !result.length) throw new Error(`Incomplete Cloudflare list for ${path}.`);
  }
};

/** Like `cloudflare`, but resolves to `undefined` for a 404. */
export const cloudflareOrNone = async <T = unknown>(token: string, method: string, path: string, body?: unknown) => {
  try {
    return await cloudflare<T>(token, method, path, body);
  } catch (error) {
    if (error instanceof CloudflareApiError && error.status === 404) return undefined;
    throw error;
  }
};

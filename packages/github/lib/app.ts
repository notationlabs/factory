import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { appJwt } from "../router/app-jwt.ts";
import { OPERATOR_CALLBACK_URL } from "../router/operators.ts";
import { type AppGrants, type AppNeeds, lacks } from "./needs.ts";
import type { GithubEvent, Permissions } from "./permissions.ts";

export { OPERATOR_CALLBACK_URL };

const GITHUB_WEB = "https://github.com";
const GITHUB_API = "https://api.github.com";
const HOMEPAGE = "https://github.com/notationlabs/factory";

const github = async <T>(
  method: string,
  path: string,
  token?: string,
  body?: unknown,
): Promise<T> => {
  const response = await fetch(`${GITHUB_API}${path}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": "notation-factory",
      "x-github-api-version": "2022-11-28",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
  if (!response.ok) {
    throw new Error(
      `GitHub ${method} ${path}: ${response.status} ${await response.text()}`,
    );
  }
  return (await response.json()) as T;
};

/** The token of your gh login, if there is one: `GH_TOKEN` wins, as it does for gh itself. */
const ghToken = () =>
  new Promise<string | undefined>((resolve) => {
    if (process.env.GH_TOKEN) return resolve(process.env.GH_TOKEN);
    execFile("gh", ["auth", "token"], (error, stdout) =>
      resolve(error ? undefined : stdout.trim() || undefined),
    );
  });

const openBrowser = (url: string) => {
  const cmd =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "explorer"
        : "xdg-open";
  execFile(cmd, [url], () => {});
};

/** What GitHub returns only when it creates an App or its key, which deploy writes to the vault. */
type AppWithSecrets = { id: string; clientId: string; privateKey: string; clientSecret: string };

type Page = { status?: number; html: string };

/**
 * Serves a page on localhost, opens it in the browser, and waits until
 * `handle` resolves to a result for one of its requests. `handle` gets each
 * request, and the page's own URL. If it throws, so does this.
 */
const askInBrowser = async <T>(
  title: string,
  handle: (request: Request, page: string) => Promise<Page & { result?: T }>,
): Promise<T> => {
  let resolve!: (result: T) => void;
  let reject!: (error: unknown) => void;
  const result = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  let page = "";
  const server = createServer(async (req, res) => {
    const send = ({ status = 200, html }: Page) => {
      res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
    };
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const answer = await handle(
        new Request(new URL(req.url ?? "/", page), {
          method: req.method,
          headers: { "content-type": req.headers["content-type"] ?? "" },
          ...(req.method === "POST" && { body: Buffer.concat(chunks) }),
        }),
        page,
      );
      send(answer);
      if (answer.result !== undefined) resolve(answer.result);
    } catch (error) {
      send({ status: 500, html: "That failed. See the terminal." });
      reject(error);
    }
  });
  await new Promise<void>((listening) => server.listen(0, "localhost", listening));
  page = `http://localhost:${(server.address() as AddressInfo).port}/`;
  console.error(`${title} in your browser: ${page}`);
  openBrowser(page);
  try {
    return await result;
  } finally {
    server.close();
  }
};

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** The App's settings page. Its owner is `org`, or else your account. */
const settingsUrl = (slug: string, org?: string) =>
  `${GITHUB_WEB}${org ? `/organizations/${org}` : ""}/settings/apps/${slug}`;

/**
 * Creates the App with GitHub's manifest flow:
 *
 * 1. A local server serves a page that posts the manifest to GitHub's new
 *    App form, under `org` if there is one, otherwise under your account.
 * 2. You confirm the App in the browser, and GitHub redirects to the local
 *    server with a one-time code.
 * 3. The code is exchanged for the App, which includes its private key and
 *    its client secret.
 */
export const createApp = async (params: {
  name: string;
  org?: string;
  hookUrl: string;
  restartUrl?: string;
  events?: GithubEvent[];
  permissions?: Permissions;
}): Promise<AppWithSecrets> => {
  const state = randomBytes(16).toString("hex");
  return askInBrowser(`Create the GitHub App ${params.name}`, async (request, page) => {
    const url = new URL(request.url);
    if (url.pathname === "/") {
      const manifest = {
        name: params.name,
        url: HOMEPAGE,
        hook_attributes: { url: params.hookUrl, active: true },
        redirect_url: `${page}callback`,
        callback_urls: [OPERATOR_CALLBACK_URL, ...(params.restartUrl ? [params.restartUrl] : [])],
        // An App on a personal account is public, so that orgs can install it.
        public: !params.org,
        default_events: params.events ?? [],
        default_permissions: params.permissions ?? {},
      };
      const owner = params.org ? `/organizations/${params.org}` : "";
      const action = `${GITHUB_WEB}${owner}/settings/apps/new?state=${state}`;
      const value = escapeHtml(JSON.stringify(manifest));
      return {
        html: `<form id="f" method="post" action="${action}"><input type="hidden" name="manifest" value="${value}"></form><script>f.submit()</script>`,
      };
    }
    const code = url.searchParams.get("code");
    if (url.pathname !== "/callback" || !code || url.searchParams.get("state") !== state) {
      return { status: 404, html: "not found" };
    }
    const app = await github<{ id: number; slug: string; client_id: string; pem: string; client_secret: string }>(
      "POST",
      `/app-manifests/${encodeURIComponent(code)}/conversions`,
    );
    console.error(`Created the GitHub App ${app.slug}, with the ID ${app.id}. Outposts name the App by this ID in .factory/config.ts.`);
    return {
      html: "App created. You can close this tab.",
      result: { id: String(app.id), clientId: app.client_id, privateKey: app.pem, clientSecret: app.client_secret },
    };
  });
};

/** Why `privateKey` or `clientSecret` isn't the App's, or undefined if both are. It asks GitHub. */
export const wrongAppSecret = async (
  app: { id: string; clientId: string },
  { privateKey, clientSecret }: { privateKey: string; clientSecret: string },
): Promise<string | undefined> => {
  try {
    const signedIn = await github<{ id: number }>("GET", "/app", await appJwt(app.id, privateKey));
    if (String(signedIn.id) !== app.id) return "The private key belongs to another App.";
  } catch {
    return "GitHub refused the private key. Upload the .pem file that GitHub downloaded when you generated the key.";
  }
  // The code is wrong on purpose. GitHub names the client secret in its error only if that's wrong too.
  const response = await fetch(`${GITHUB_WEB}/login/oauth/access_token`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", "user-agent": "notation-factory" },
    body: JSON.stringify({ client_id: app.clientId, client_secret: clientSecret, code: "none" }),
  });
  const { error } = (await response.json()) as { error?: string };
  return error === "incorrect_client_credentials" ? "GitHub refused the client secret." : undefined;
};

/**
 * Adopts the App named `slug`, so that a hub can use an App that it didn't
 * create, such as the App of a hub that was destroyed:
 *
 * 1. A local page lists what to do on the App's settings page, and takes the
 *    private key and the client secret that you generate there.
 * 2. GitHub checks both, and the page asks again if one is wrong.
 * 3. If the App lacks events or permissions, `requestAppChange` opens the
 *    page to add them.
 *
 * The router's sync sets the App's webhook to the hub's.
 */
export const adoptApp = async (params: {
  slug: string;
  org?: string;
  restartUrl?: string;
  events?: GithubEvent[];
  permissions?: Permissions;
}): Promise<AppWithSecrets> => {
  const { slug, org } = params;
  const found = await github<{ id: number; client_id: string; owner: { login: string } }>(
    "GET",
    `/apps/${encodeURIComponent(slug)}`,
    await ghToken(),
  );
  if (org && found.owner.login.toLowerCase() !== org.toLowerCase()) {
    throw new Error(`The GitHub App ${slug} belongs to ${found.owner.login}, not to ${org}.`);
  }
  const app = { id: String(found.id), clientId: found.client_id };
  const state = randomBytes(16).toString("hex");
  const settings = settingsUrl(slug, org);
  const redirects = [OPERATOR_CALLBACK_URL, ...(params.restartUrl ? [params.restartUrl] : [])];
  const form = (error?: string) => `<!doctype html><title>Adopt ${escapeHtml(slug)}</title>
<body style="font: 16px/1.5 system-ui; max-width: 40em; margin: 3em auto">
<h1>Adopt the GitHub App ${escapeHtml(slug)}</h1>
${error ? `<p role="alert"><strong>${escapeHtml(error)}</strong></p>` : ""}
<p>Open <a href="${escapeHtml(settings)}" target="_blank">the App's settings page</a>, and do the following there:</p>
<ol>
<li>Under <b>Client secrets</b>, generate a client secret, and copy it.</li>
<li>Under <b>Redirect URLs</b>, add these URLs if they aren't there:<br>${redirects.map((url) => `<code>${escapeHtml(url)}</code>`).join("<br>")}</li>
<li>Under <b>Webhook</b>, check that <b>Active</b> is ticked, and save. Factory sets the URL and the secret.</li>
<li>Under <b>Private keys</b>, generate a private key, which your browser downloads.</li>
</ol>
<form method="post" enctype="multipart/form-data">
<input type="hidden" name="state" value="${state}">
<p><label>Private key<br><input type="file" name="privateKey" accept=".pem" required></label></p>
<p><label>Client secret<br><input type="password" name="clientSecret" autocomplete="off" required size="50"></label></p>
<button>Adopt</button>
</form>`;

  const adopted = await askInBrowser<AppWithSecrets>(`Adopt the GitHub App ${slug}`, async (request) => {
    if (new URL(request.url).pathname !== "/") return { status: 404, html: "not found" };
    if (request.method !== "POST") return { html: form() };
    const data = await request.formData();
    if (data.get("state") !== state) return { status: 403, html: form("The page is out of date.") };
    const key = data.get("privateKey");
    const secrets = {
      privateKey: (typeof key === "string" ? key : ((await key?.text()) ?? "")).trim(),
      clientSecret: String(data.get("clientSecret") ?? "").trim(),
    };
    const wrong = await wrongAppSecret(app, secrets);
    if (wrong) return { status: 400, html: form(wrong) };
    return { html: "App adopted. You can close this tab, and delete the private key file.", result: { ...app, ...secrets } };
  });
  console.error(`Adopted the GitHub App ${slug}, with the ID ${app.id}. Outposts name the App by this ID in .factory/config.ts.`);
  const missing = await missingFromApp(slug, params);
  if (missing.permissions.length || missing.events.length) await requestAppChange({ id: app.id, org }, params);
  return adopted;
};

/**
 * The current slug of the App with id `id`, which changes when the App is
 * renamed. GitHub's REST API only finds an App by its slug, so this asks
 * GraphQL for the App's node. GitHub has deprecated this form of node ID, but
 * still resolves it, and its newer form includes the owner's ID.
 */
export const appSlug = async (id: string): Promise<string> => {
  const token = await ghToken();
  if (!token) {
    throw new Error(`Looking up the GitHub App ${id} needs a GitHub token. Run \`gh auth login\`, or set GH_TOKEN.`);
  }
  const nodeId = Buffer.from(`03:App${id}`).toString("base64");
  const { data, errors } = await github<{
    data?: { node?: { slug?: string } | null };
    errors?: { message: string }[];
  }>(
    "POST",
    "/graphql",
    token,
    { query: "query($id: ID!) { node(id: $id) { ... on App { slug } } }", variables: { id: nodeId } },
  );
  const slug = data?.node?.slug;
  if (!slug) throw new Error(`Looking up the GitHub App ${id} failed: ${errors?.[0]?.message ?? "GitHub returned no App"}`);
  return slug;
};

/**
 * The App's owner, and whether the App is public. Only the owner can install a
 * private App. GitHub only shows a private App to a request that's signed in.
 */
export const appVisibility = async (slug: string): Promise<{ owner: string; public: boolean }> => {
  const path = `/apps/${encodeURIComponent(slug)}`;
  const app = await github<{ owner: { login: string } }>("GET", path, await ghToken());
  const anonymous = await fetch(`${GITHUB_API}${path}`, {
    headers: { accept: "application/vnd.github+json", "user-agent": "notation-factory" },
  });
  return { owner: app.owner.login, public: anonymous.ok };
};

/** Reads the App by its id, which fails if the App is gone. The lookup needs your gh login or GH_TOKEN. */
export const readApp = async (key: { id: string }): Promise<{ id: string; clientId: string }> => {
  const slug = await appSlug(key.id);
  const app = await github<{ client_id: string }>("GET", `/apps/${encodeURIComponent(slug)}`, await ghToken());
  return { id: key.id, clientId: app.client_id };
};

/** Opens the App's advanced settings, where its owner must delete it. */
export const requestAppDeletion = async (key: { id: string; org?: string }): Promise<void> => {
  const slug = await appSlug(key.id);
  const url = `${settingsUrl(slug, key.org)}/advanced`;
  console.error(`Delete the GitHub App ${slug} on its settings page: ${url}\nTo use it with another hub, keep it, and set \`app: "${slug}"\` on that hub's github.Connection.`);
  openBrowser(url);
};

/**
 * GitHub has no API for an App's redirect URLs, so this opens the App's
 * settings page and prints the URL to add there. It doesn't wait, since
 * GitHub's API doesn't show the redirect URLs either.
 */
export const requestCallbackUrl = async (key: { id: string; org?: string }, url: string): Promise<void> => {
  const slug = await appSlug(key.id);
  const settings = settingsUrl(slug, key.org);
  console.error(`Add ${url} as a redirect URL of the GitHub App ${slug} on ${settings}, and save. Restart links of lost runs sign people in through it.`);
  openBrowser(settings);
};

/** How long a deploy waits for you to save an App's new permissions and events. */
const APP_CHANGE_TIMEOUT_MS = 15 * 60 * 1000;

const APP_CHANGE_POLL_MS = 5000;

/** The App's permissions and events. The lookup needs your gh login or GH_TOKEN if the App is private. */
export const appGrants = async (slug: string) => github<AppGrants>("GET", `/apps/${encodeURIComponent(slug)}`, await ghToken());

/** The permissions and events of `needs` that the App doesn't have. */
const missingFromApp = async (slug: string, needs: Partial<AppNeeds>) => lacks(await appGrants(slug), needs);

/**
 * GitHub has no API for an App's events and permissions, so you change them
 * in the browser:
 * 1. Opens the App's permissions page, and prints what to set there.
 * 2. Waits until the App has them. Fails the deploy after 15 minutes.
 * 3. Opens the App's installations, where each installation accepts the new
 *    permissions. Deploy doesn't wait for that, since checking it needs the
 *    App's private key.
 */
export const requestAppChange = async (
  key: { id: string; org?: string },
  change: { events?: GithubEvent[]; permissions?: Permissions },
): Promise<void> => {
  const slug = await appSlug(key.id);
  let missing = await missingFromApp(slug, change);
  if (missing.permissions.length || missing.events.length) {
    const url = `${settingsUrl(slug, key.org)}/permissions`;
    console.error(
      [
        `Set the GitHub App ${slug}'s permissions and events on ${url}, and save:`,
        `  permissions: ${missing.permissions.map(([name, level]) => `${name}: ${level}`).join(", ") || "no change"}`,
        `  events: ${missing.events.join(", ") || "no change"}`,
      ].join("\n"),
    );
    openBrowser(url);
    const deadline = Date.now() + APP_CHANGE_TIMEOUT_MS;
    while (missing.permissions.length || missing.events.length) {
      if (Date.now() > deadline) {
        throw new Error(`The GitHub App ${slug} didn't get its new permissions and events within 15 minutes.`);
      }
      await new Promise((done) => setTimeout(done, APP_CHANGE_POLL_MS));
      missing = await missingFromApp(slug, change);
    }
  }
  const installations = `${GITHUB_WEB}/apps/${slug}/installations/new`;
  console.error(`Accept the GitHub App ${slug}'s new permissions on each installation: ${installations}`);
  openBrowser(installations);
};

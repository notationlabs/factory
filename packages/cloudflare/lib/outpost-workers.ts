import { cloudflare, cloudflareOrNone } from "./cloudflare-api.ts";

/** The code of an outpost Worker until its first build deploys. `postRun` recognises its response. */
const PLACEHOLDER = `export default { fetch: () => new Response("building", { status: 503 }) };`;

/** The Worker's tag, if the Worker exists. Workers Builds identifies a Worker by its tag, which is the same for all of its versions. */
export const getWorkerTag = async (token: string, accountId: string, worker: string) =>
  (
    await cloudflareOrNone<{ default_environment: { script: { tag: string } } }>(
      token,
      "GET",
      `/accounts/${accountId}/workers/services/${worker}`,
    )
  )?.default_environment.script.tag;

/** Uploads the placeholder as the Worker `worker`, and resolves to its tag. */
export const createPlaceholder = async (token: string, accountId: string, worker: string, compatibilityDate: string) => {
  const form = new FormData();
  form.append(
    "metadata",
    new Blob([JSON.stringify({ main_module: "placeholder.js", compatibility_date: compatibilityDate })], { type: "application/json" }),
  );
  form.append("placeholder.js", new Blob([PLACEHOLDER], { type: "application/javascript+module" }), "placeholder.js");
  return (await cloudflare<{ tag: string }>(token, "PUT", `/accounts/${accountId}/workers/scripts/${worker}`, form)).tag;
};

/** A container application. `image` is what its containers run, by digest. */
type Application = { id: string; name: string; configuration?: { image?: string } };

// Cloudflare refuses a container application's name with `--`, so the
// outpost config collapses dashes, and names are compared the same way.
const collapse = (name: string) => name.replace(/-{2,}/g, "-");

const applications = (token: string, accountId: string) =>
  cloudflare<Application[]>(token, "GET", `/accounts/${accountId}/containers/applications`);

/** The repository in Cloudflare's registry that the builds of the outpost Worker `worker` push to. It's the container application's name. */
export const imageRepository = collapse;

/** The container application of the outpost Worker `worker`, if a build has deployed it. */
export const getApplication = async (token: string, accountId: string, worker: string) =>
  (await applications(token, accountId)).find(({ name }) => name === collapse(worker));

const deleteApplication = (token: string, accountId: string, application: Application) =>
  cloudflareOrNone(token, "DELETE", `/accounts/${accountId}/containers/applications/${application.id}`);

/**
 * Deletes the outpost Worker `worker` and its container application.
 * Deleting a Worker leaves its container application in place.
 */
export const deleteOutpostWorker = async (token: string, accountId: string, worker: string) => {
  await cloudflareOrNone(token, "DELETE", `/accounts/${accountId}/workers/scripts/${worker}?force=true`);
  await deleteContainerApplications(token, accountId, worker);
};

/** Deletes the container application of the outpost Worker `worker`. */
export const deleteContainerApplications = async (token: string, accountId: string, worker: string) => {
  const name = collapse(worker);
  for (const application of await applications(token, accountId)) {
    if (application.name === name || application.name.startsWith(`${name}-`)) {
      await deleteApplication(token, accountId, application);
    }
  }
};

/** Deletes every outpost Worker whose name starts with `${prefix}-`, and every container application of one. */
export const deleteOutpostWorkers = async (token: string, accountId: string, prefix: string) => {
  const scripts = await cloudflare<{ id: string }[]>(token, "GET", `/accounts/${accountId}/workers/scripts`);
  for (const { id } of scripts) {
    if (id.startsWith(`${prefix}-`)) {
      await cloudflareOrNone(token, "DELETE", `/accounts/${accountId}/workers/scripts/${id}?force=true`);
    }
  }
  const start = `${collapse(prefix)}-`;
  for (const application of await applications(token, accountId)) {
    if (application.name.startsWith(start)) await deleteApplication(token, accountId, application);
  }
};

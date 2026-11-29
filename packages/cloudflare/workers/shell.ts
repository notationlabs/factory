import type { Instance, ReleaseRequest, ShellAccess, ShellRefusal, ShellRequest } from "@notation/factory";
import { type AttachResult, deriveKey, hmacHex, timingSafeEqual } from "@notation/factory/router";
import {
  LEASE_MS,
  OUTPOST_HEADERS,
  type OutpostInstances,
  type OutpostRelease,
  type OutpostShell,
  type OutpostShellResult,
} from "./outpost-api.ts";

/** The user that `wrangler containers ssh` connects as. */
const SSH_USER = "cloudchamber";

/** How the deployer reaches one outpost Worker. `url` is the Worker's origin. */
export type OutpostAccess = { accountId: string; worker: string; url: string; rootKey: string };

const requestKey = (rootKey: string, worker: string) => deriveKey(rootKey, `outpost-access:${worker}`);

const signed = async (rootKey: string, worker: string, timestamp: string, path: string, body: string) =>
  hmacHex(await requestKey(rootKey, worker), `${timestamp}.${path}.${body}`);

/** Whether `signature` is the deployer's signature of a request to `path` of the outpost Worker `worker`. */
export const verifyOutpostRequest = async (
  rootKey: string,
  worker: string,
  path: string,
  timestamp: string,
  body: string,
  signature: string,
) => timingSafeEqual(await signed(rootKey, worker, timestamp, path, body), signature);

const errorOf = (text: string) => {
  try {
    const { error } = JSON.parse(text) as { error?: unknown };
    return typeof error === "string" ? error : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Posts `body` to `path` of the outpost Worker, signed for that path, and
 * resolves to its JSON answer. Resolves to "building" while the Worker is the
 * placeholder that stands until the image's first build deploys.
 */
const postOutpost = async <T>(access: OutpostAccess, path: string, body: unknown): Promise<T | "building"> => {
  const text = JSON.stringify(body);
  const timestamp = String(Date.now());
  const signature = await signed(access.rootKey, access.worker, timestamp, path, text);
  const response = await fetch(`${access.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", [OUTPOST_HEADERS.timestamp]: timestamp, [OUTPOST_HEADERS.signature]: signature },
    body: text,
  });
  const answer = await response.text();
  if (response.status === 503 && answer === "building") return "building";
  if (!response.ok) throw new Error(errorOf(answer) ?? `The outpost Worker ${access.worker} answered ${response.status}: ${answer.slice(0, 500)}`);
  return JSON.parse(answer) as T;
};

/** The container's instances that have taken a run, from the outpost Worker's record of them. */
export const listInstances = async (access: OutpostAccess, repo: string, container: string): Promise<Instance[]> => {
  const result = await postOutpost<OutpostInstances>(access, "/instances", {});
  if (result === "building") return [];
  return result.instances.map(({ name, running }) => ({ repo, container, name, running }));
};

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * What the SSH session runs in the container: it becomes `factory` if it
 * runs as root, with `runuser`, `setpriv` or `su`, whichever the image has.
 * Then it reads the credentials in `envFile`, changes to the worktree, and
 * runs `args`, or else an interactive shell. It exits with a message, and
 * doesn't run anything, if it can't become `factory` or can't read the
 * credentials, which only `factory` may read.
 */
export const remoteCommand = (answer: AttachResult, args: string[] = []) => {
  const env = shellQuote(answer.envFile);
  const script = [
    `if [ ! -r ${env} ]; then echo "factory: The SSH session runs as $(id -un), which can't read the instance's credentials in "${env}". It needs to run as root or as factory." >&2; exit 1; fi`,
    `set -a; . ${env}; set +a`,
    `cd ${shellQuote(answer.cwd)} || exit 1`,
    `if [ $# -gt 0 ]; then exec "$@"; fi`,
    `if command -v bash >/dev/null 2>&1; then exec bash; fi`,
    `exec sh`,
  ].join("; ");
  const inner = ["sh", "-c", script, "factory-shell", ...args].map(shellQuote).join(" ");
  const has = (tool: string) => `command -v ${tool} >/dev/null 2>&1`;
  return [
    `if [ "$(id -u)" != 0 ]; then exec ${inner}`,
    `elif ${has("runuser")}; then exec runuser -u factory -- ${inner}`,
    `elif ${has("setpriv")}; then exec setpriv --reuid="$(id -u factory)" --regid="$(id -g factory)" --init-groups -- ${inner}`,
    // su passes the arguments after the user to the shell, which runs them as `$@`.
    `elif ${has("su")}; then exec su factory -s /bin/sh -c 'exec "$@"' factory-su ${inner}`,
    `else echo "factory: The SSH session runs as root, and the container has no runuser, setpriv or su to become factory." >&2; exit 1; fi`,
  ].join("; ");
};

/**
 * The command that connects to the container `instance` through `wrangler
 * containers ssh`, as a ProxyCommand for OpenSSH, so that `ssh` exits with
 * the remote command's exit code. Each container has its own host key, so
 * the command doesn't check or keep it. `tty` asks for a terminal, for an
 * interactive shell or interface.
 */
export const sshArgv = (instance: string, remote: string, tty: boolean) => [
  "ssh",
  "-o",
  "ProxyCommand=wrangler containers ssh %h",
  "-o",
  "StrictHostKeyChecking=no",
  "-o",
  "UserKnownHostsFile=/dev/null",
  "-o",
  "LogLevel=ERROR",
  ...(tty ? ["-t"] : []),
  `${SSH_USER}@${instance}`,
  "--",
  remote,
];

/**
 * Wakes the instance through its outpost Worker, has the runner restore it,
 * and answers with the SSH command. A request with `lease` renews that
 * lease, and resolves to "lapsed" if the runner no longer has it. A runner's
 * 409 or 422 resolves to a `ShellRefusal`. The lease lasts `LEASE_MS`.
 */
export const openShell = async (access: OutpostAccess, request: ShellRequest): Promise<ShellAccess | ShellRefusal | "lapsed"> => {
  const lease = request.lease ?? crypto.randomUUID();
  const body: OutpostShell = {
    name: request.name,
    container: request.container,
    lease,
    ...(request.lease !== undefined && { renew: true }),
    runtimes: request.runtimes,
    attach: {
      repo: request.repo,
      files: request.files,
      cloneToken: request.cloneToken,
      tokens: request.tokens,
      ...(request.session && { session: request.session }),
    },
  };
  const result = await postOutpost<OutpostShellResult>(access, "/shell", body);
  if (result === "building") throw new Error(`The container \`${request.container}\`'s first image build hasn't finished.`);
  if ("lapsed" in result) return "lapsed";
  if ("refused" in result) return result;
  const { id, answer } = result;
  const remote = remoteCommand(answer, request.command ?? answer.command);
  return {
    argv: sshArgv(id, remote, request.command === undefined),
    // wrangler asks which account to use when the login has more than one.
    env: { CLOUDFLARE_ACCOUNT_ID: access.accountId },
    lease,
    leaseMs: LEASE_MS,
    ...(answer.notes?.length && { notes: answer.notes }),
  };
};

/** Has the instance's runner end the lease. */
export const releaseShell = async (access: OutpostAccess, request: ReleaseRequest) => {
  const body: OutpostRelease = { name: request.name, lease: request.lease };
  await postOutpost<{ ok: true }>(access, "/release", body);
};

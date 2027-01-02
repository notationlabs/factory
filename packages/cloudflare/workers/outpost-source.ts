import type { OutpostConfig } from "@notation/factory/router";
import { contextFiles } from "../lib/build-context.ts";
import { sha256 } from "../lib/sha256.ts";
import { CONTAINER_CLASS, SERVICE_GATEWAY } from "./outpost-api.ts";
import type { AuthorizedKey, OutpostSettings } from "./outpost-settings.ts";
import { spriteSize } from "./sprite-machine.ts";

/**
 * The SSH settings of an outpost Worker's container in its `wrangler.json`.
 * Without keys, SSH stays off.
 */
export const sshConfig = (keys: AuthorizedKey[] = []) =>
  keys.length
    ? { ssh: { enabled: true }, authorized_keys: keys.map(({ name, publicKey }) => ({ name, public_key: publicKey })) }
    : {};

/** A runtime's account, as the deployer binds it. `setup` is the script that installs the runtime's CLI. */
export type RuntimeAccount = { setup?: string };

export const DOCKER_BIN = "factory-docker";

// The registry can store a layer but take too long to acknowledge it. Retry
// the same tag while Docker still has the image. A fresh build changes layer
// digests and has to upload those layers again.
const docker = `#!/bin/sh
set -eu
if [ "$#" -eq 0 ] || [ "$1" != push ]; then
  exec docker "$@"
fi

errors=$(mktemp)
trap 'rm -f "$errors"' EXIT
for delay in 30 60 120; do
  status=0
  docker "$@" 2>"$errors" || status=$?
  cat "$errors" >&2
  if [ "$status" -eq 0 ] || ! grep -Fq 'timeout awaiting response headers' "$errors"; then
    exit "$status"
  fi
  echo "Docker push timed out. Retrying the same image in $delay seconds." >&2
  sleep "$delay"
done
docker "$@"
`;

/**
 * The layers the deployer adds to the end of every container's Dockerfile:
 * bun, which runs the runner, git, earlyoom if the image has apt-get, the
 * container's runtimes' setups as root, and a user other than root who owns
 * `/data`, whom the entrypoint becomes. The runner runs without earlyoom if
 * the image doesn't have it.
 */
const factoryLayers = (runtimes: number) => `

# Notation Factory's layers, which the deployer adds to every image.
USER root
COPY --from=oven/bun:1-debian /usr/local/bin/bun /usr/local/bin/bun
RUN command -v git >/dev/null 2>&1 || { apt-get update \\
 && apt-get install -y --no-install-recommends ca-certificates git \\
 && rm -rf /var/lib/apt/lists/*; }
RUN command -v earlyoom >/dev/null 2>&1 || ! command -v apt-get >/dev/null 2>&1 || { apt-get update \\
 && apt-get install -y --no-install-recommends earlyoom \\
 && rm -rf /var/lib/apt/lists/*; }
${
  runtimes === 0
    ? "# The container lists no runtimes."
    : `COPY factory-runtimes /tmp/factory-runtimes
RUN for setup in /tmp/factory-runtimes/*.sh; do echo "Installing $setup"; sh "$setup" || exit $?; done \\
 && rm -rf /tmp/factory-runtimes`
}
# Claude Code refuses --dangerously-skip-permissions as root, so the
# entrypoint starts as root, lowers its OOM score and becomes factory.
RUN { id -u factory >/dev/null 2>&1 || useradd --create-home --home-dir /data/home --shell /bin/bash factory; } \\
 && mkdir -p /data/home \\
 && chown -R factory:factory /data
USER root
ENV HOME=/data/home
WORKDIR /data/home
EXPOSE 8080
`;

const INSTANCE_TYPES = ["lite", "basic", "standard-1", "standard-2", "standard-3", "standard-4"];

/**
 * The Cloudflare instance type of a container: its `instanceType`, or else
 * `standard-1`. A custom size becomes Wrangler's
 * `{ vcpu, memory_mib, disk_mb }`, if it has Cloudflare's documented
 * minimums. Its maximums are account limits, which an account can have
 * raised, and Wrangler checks them against the account when it deploys.
 */
export const instanceType = (container: OutpostConfig["containers"][string]) => {
  const type = container.instanceType ?? "standard-1";
  if (typeof type === "object") {
    const { vcpu, memoryMib, diskMb } = type;
    if (!(vcpu >= 0.0625)) throw new Error(`Cloudflare's smallest custom instance has vcpu 0.0625, and the container asks for ${vcpu}.`);
    if (!(memoryMib >= 256)) throw new Error(`Cloudflare's smallest custom instance has memoryMib 256, and the container asks for ${memoryMib}.`);
    if (!(diskMb >= 2000)) throw new Error(`Cloudflare's smallest custom instance has diskMb 2000, and the container asks for ${diskMb}.`);
    return { vcpu, memory_mib: memoryMib, disk_mb: diskMb };
  }
  if (!INSTANCE_TYPES.includes(type)) {
    throw new Error(`Cloudflare has no instance type \`${type}\`. Use one of ${INSTANCE_TYPES.map((t) => `\`${t}\``).join(", ")}.`);
  }
  return type;
};

/**
 * The files the deployer adds to a container's build context for its image,
 * and where the build finds the Dockerfile. The Dockerfile is the
 * container's `image`, or else Factory's default, with Factory's layers at
 * the end. It's at the root of the source, outside the build context:
 * - A container with no `image` builds with the source's root as its
 *   context, and its runtimes' setups as `factory-runtimes/<id>.sh`.
 * - A container with an `image` builds with `.factory/` as its context, and
 *   the setups as `.factory/factory-runtimes/<id>.sh`. A runtime with no
 *   setup is the image's to install.
 *
 * `reads` is the paths in `.factory/` that the Dockerfile can copy.
 */
export const imageSource = (
  container: OutpostConfig["containers"][string],
  files: Record<string, string>,
  accounts: Record<string, RuntimeAccount>,
  defaultDockerfile: string,
) => {
  const source: Record<string, string> = {
    ".env": `WRANGLER_DOCKER_BIN=./${DOCKER_BIN}\n`,
    [DOCKER_BIN]: docker,
  };
  const setups = container.runtimes.map((id) => ({ id, setup: accounts[id]?.setup }));
  let dockerfile = defaultDockerfile;
  let context = ".";
  if (container.image) {
    const path = container.image.replace(/^\.\//, "");
    const own = files[path];
    if (own === undefined) throw new Error(`The image .factory/${path} doesn't exist.`);
    dockerfile = own;
    context = "./.factory";
  } else {
    const missing = setups.find(({ setup }) => !setup);
    if (missing) {
      throw new Error(
        `The hub has no setup for the runtime ${missing.id}. Give the container an image that installs it, or deploy the hub with an account for ${missing.id}.`,
      );
    }
  }
  const dir = container.image ? ".factory/" : "";
  const installed = setups.filter(({ setup }) => setup);
  for (const { id, setup } of installed) source[`${dir}factory-runtimes/${id}.sh`] = setup!;
  source.Dockerfile = `${dockerfile.trimEnd()}${factoryLayers(installed.length)}ENV FACTORY_IMAGE_RUNTIMES=${encodeURIComponent(JSON.stringify(container.runtimes))}\n`;
  return { source, image: "./Dockerfile", context, reads: contextFiles(dockerfile, Object.keys(files)) };
};

/**
 * The hash of a container's source, which is built again when the hash
 * changes. The source has all of `.factory/`, but a build takes many minutes,
 * so the hash leaves out the files in `.factory/` that aren't in `reads`.
 */
export const sourceHash = (source: Record<string, string>, executables: string[], factoryFiles: string[], reads: string[]) => {
  const unread = new Set(factoryFiles.map((path) => `.factory/${path}`));
  for (const path of reads) unread.delete(`.factory/${path}`);
  const entries = Object.entries(source)
    .filter(([path]) => !unread.has(path))
    .sort(([a], [b]) => a.localeCompare(b));
  return sha256(JSON.stringify([entries, executables.filter((path) => !unread.has(path))]));
};

/**
 * How long an instance is safe from a rollout after it starts, in seconds.
 * Cloudflare otherwise replaces a busy instance as soon as it has a new
 * image. This covers a `runTimeout` of up to 12 hours, and an hour for the
 * work around the agent. A rollout can interrupt a longer run. The period
 * doesn't come from the container's own `runTimeout`, because a change of that
 * would then build the image again. Idle instances don't delay a rollout for
 * this long, because they sleep first.
 */
const ROLLOUT_GRACE_S = 13 * 60 * 60;

/**
 * The `wrangler.json` of the outpost Worker `worker`, which runs the
 * container `id` of `repo`. `image` is the container's `imageSource`.
 */
export const wranglerConfig = (
  settings: OutpostSettings,
  worker: string,
  repo: string,
  id: string,
  container: OutpostConfig["containers"][string],
  image: { image: string; context: string },
) => {
  const type = instanceType(container);
  const sprite = settings.sprites?.some((s) => s.repo.toLowerCase() === repo.toLowerCase() && s.container === id);
  const config = {
    name: worker,
    main: "outpost.js",
    no_bundle: true,
    compatibility_date: settings.compatibilityDate,
    // Cloudflare refuses a Worker's fetch of another workers.dev URL on the
    // same account without it, and containers reply through the router's.
    compatibility_flags: ["global_fetch_strictly_public"],
    workers_dev: true,
    // Cloudflare refuses preview URLs for a Worker name over 54 characters.
    preview_urls: false,
    observability: { enabled: true },
    containers: [
      {
        // Wrangler names the application `<worker>-<class>`, and Cloudflare
        // refuses a name with `--`, which Notation's generated names have.
        name: worker.replace(/-{2,}/g, "-"),
        class_name: CONTAINER_CLASS,
        image: image.image,
        image_build_context: image.context,
        max_instances: settings.maxInstances,
        instance_type: type,
        rollout_active_grace_period: ROLLOUT_GRACE_S,
        ...(settings.regions && { constraints: { regions: settings.regions } }),
        ...sshConfig(settings.authorizedKeys),
      },
    ],
    durable_objects: { bindings: [{ name: "OUTPOSTS", class_name: CONTAINER_CLASS }] },
    migrations: [{ tag: "v1", new_sqlite_classes: [CONTAINER_CLASS] }],
    services: [
      { binding: "DEPLOYER", service: settings.deployer },
      { binding: "SERVICES", service: settings.routerWorker, entrypoint: SERVICE_GATEWAY },
    ],
    vars: {
      WORKER_NAME: worker,
      REPO: repo,
      CONTAINER: id,
      RUNTIMES: container.runtimes,
      SLEEP_AFTER: settings.sleepAfter,
      MAX_INSTANCES: String(settings.maxInstances),
      ...(sprite && { SPRITE: spriteSize(type) }),
    },
  };
  return `${JSON.stringify(config, null, 2)}\n`;
};

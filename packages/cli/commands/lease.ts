import { spawn } from "node:child_process";
import { constants } from "node:os";
import type { ShellAccess } from "@notation/factory";

/** Renewals are at least this far apart, including retries after a failed one. */
export const MIN_RENEW_MS = 10_000;

/** How long to wait before renewing a lease that lasts until `leaseUntil`: half the time that's left, so a failed renewal has time for retries. */
export const renewDelay = (leaseUntil: number, now: number) => Math.max(MIN_RENEW_MS, Math.floor((leaseUntil - now) / 2));

export type LeaseKeeper = {
  /** The lease as the last answer named it. */
  readonly lease: string;
  /** Stops renewing, and waits for a renewal in flight. */
  stop: () => Promise<void>;
};

/**
 * Renews `access`'s lease with `renew` before it lapses, until `stop`. A
 * failed renewal is retried, and each failure is reported with `warn`.
 */
export const keepLease = (
  access: Pick<ShellAccess, "lease" | "leaseUntil">,
  renew: (lease: string) => Promise<Pick<ShellAccess, "lease" | "leaseUntil">>,
  warn: (message: string) => void = (message) => console.error(`factory: ${message}`),
): LeaseKeeper => {
  let { lease, leaseUntil } = access;
  let stopped = false;
  let inFlight: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    timer = setTimeout(tick, renewDelay(leaseUntil, Date.now()));
  };
  const tick = () => {
    inFlight = renew(lease).then(
      (renewed) => {
        lease = renewed.lease;
        leaseUntil = renewed.leaseUntil;
      },
      (error) => {
        const lapsed = Date.now() >= leaseUntil ? " The lease has lapsed, so the instance may sleep." : "";
        warn(`Couldn't renew the lease: ${error instanceof Error ? error.message : error}.${lapsed} Trying again.`);
      },
    );
    inFlight.then(() => {
      inFlight = undefined;
      if (!stopped) schedule();
    });
  };
  schedule();
  return {
    get lease() {
      return lease;
    },
    stop: async () => {
      stopped = true;
      clearTimeout(timer);
      await inFlight;
    },
  };
};

/** The exit code of a process that exited with `code`, or was killed by `signal`, as a shell reports it. */
export const exitCode = (code: number | null, signal: NodeJS.Signals | null) =>
  code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1);

/**
 * Runs `argv` attached to the terminal, and resolves with its exit code.
 * Programs like wrangler misbehave when their output is piped, so the child
 * inherits stdio. Ctrl-C reaches the child through the terminal, so the CLI
 * ignores SIGINT while the child runs, and passes SIGTERM and SIGHUP on.
 */
export const runAttached = (argv: string[], env: Record<string, string> = {}) =>
  new Promise<number>((resolve, reject) => {
    const [file, ...args] = argv;
    if (!file) return reject(new Error("The hub answered with no command to run."));
    const child = spawn(file, args, { stdio: "inherit", env: { ...process.env, ...env } });
    const ignore = () => {};
    const forward = (signal: NodeJS.Signals) => child.kill(signal);
    process.on("SIGINT", ignore);
    process.on("SIGTERM", forward);
    process.on("SIGHUP", forward);
    const done = () => {
      process.off("SIGINT", ignore);
      process.off("SIGTERM", forward);
      process.off("SIGHUP", forward);
    };
    child.on("error", (error: NodeJS.ErrnoException) => {
      done();
      reject(error.code === "ENOENT" ? new Error(`The hub's command needs ${file}, which isn't on your PATH.`) : error);
    });
    child.on("exit", (code, signal) => {
      done();
      resolve(exitCode(code, signal));
    });
  });

/**
 * Connects to an instance with `access`, and resolves with the command's exit
 * code:
 * 1. Prints the notes on what the instance couldn't restore.
 * 2. Runs `access.argv` attached to the terminal, renewing the lease meanwhile.
 * 3. Releases the lease when the command exits.
 */
export const connect = async (
  access: ShellAccess,
  renew: (lease: string) => Promise<ShellAccess>,
  release: (lease: string) => Promise<unknown>,
) => {
  for (const note of access.notes ?? []) console.error(`Note: ${note}`);
  const keeper = keepLease(access, renew);
  let code: number;
  try {
    code = await runAttached(access.argv, access.env);
  } finally {
    await keeper.stop();
    await release(keeper.lease).catch((error) =>
      console.error(`factory: Couldn't release the lease, so the instance stays awake until it lapses: ${error instanceof Error ? error.message : error}`),
    );
  }
  return code;
};

import { spawn } from "node:child_process";
import { constants } from "node:os";
import type { ShellAccess } from "@notation/factory";
import { HubError } from "./operator.ts";
import { err, mark, printProblem } from "./style.ts";

/** Renewals are at least this far apart, including retries after a failed one. */
export const MIN_RENEW_MS = 10_000;

/** How long to wait before renewing a lease that lasts until `until`: half the time that's left, so a failed renewal has time for retries. */
export const renewDelay = (until: number, now: number) => Math.max(MIN_RENEW_MS, Math.floor((until - now) / 2));

export type LeaseKeeper = {
  /** Stops renewing, and waits for a renewal in flight. */
  stop: () => Promise<void>;
};

/**
 * Renews `access`'s lease with `renew` before it lapses, until `stop`. Each
 * answer's `leaseMs` counts from when the answer arrived, so the hub's clock
 * doesn't matter. A
 * failed renewal is retried, and each failure is reported with `warn`. If
 * the hub answers 410, the instance no longer has the lease. If it answers
 * 401 or 403, the lease token expired or no role allows the lease any more.
 * Either way it stops renewing and calls `lapsed` with the status.
 */
export const keepLease = (
  access: Pick<ShellAccess, "lease" | "leaseMs">,
  renew: (lease: string) => Promise<Pick<ShellAccess, "leaseMs">>,
  lapsed: (status: number) => void,
  warn: (message: string) => void = (message) => printProblem(message, "warning"),
): LeaseKeeper => {
  const { lease } = access;
  let until = Date.now() + access.leaseMs;
  let stopped = false;
  let inFlight: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    timer = setTimeout(tick, renewDelay(until, Date.now()));
  };
  const tick = () => {
    inFlight = renew(lease).then(
      (renewed) => {
        until = Date.now() + renewed.leaseMs;
      },
      (error) => {
        if (error instanceof HubError && [401, 403, 410].includes(error.status)) {
          stopped = true;
          lapsed(error.status);
          return;
        }
        const late = Date.now() >= until ? " The lease has lapsed, so the instance may sleep." : "";
        warn(`Couldn't renew the lease: ${error instanceof Error ? error.message : error}.${late} Trying again.`);
      },
    );
    inFlight.then(() => {
      inFlight = undefined;
      if (!stopped) schedule();
    });
  };
  schedule();
  return {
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
 * When `end` aborts, the child gets SIGTERM.
 */
export const runAttached = (argv: string[], env: Record<string, string> = {}, end?: AbortSignal) =>
  new Promise<number>((resolve, reject) => {
    const [file, ...args] = argv;
    if (!file) return reject(new Error("The hub answered with no command to run."));
    const child = spawn(file, args, { stdio: "inherit", env: { ...process.env, ...env } });
    const ignore = () => {};
    const forward = (signal: NodeJS.Signals) => child.kill(signal);
    const terminate = () => child.kill("SIGTERM");
    process.on("SIGINT", ignore);
    process.on("SIGTERM", forward);
    process.on("SIGHUP", forward);
    end?.addEventListener("abort", terminate);
    const done = () => {
      end?.removeEventListener("abort", terminate);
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

/** How the CLI renews and releases a connection's lease. */
export type LeaseCalls = {
  renew: (lease: string) => Promise<ShellAccess>;
  release: (lease: string) => Promise<unknown>;
};

/**
 * When the command exits 255 within `quickMs` of starting, `connect` waits
 * `waitMs` and runs it again, until `forMs` have passed since the first try.
 * `ssh` exits 255 when it can't connect, and an instance that the hub just
 * woke may not take SSH connections for a few seconds after its runner is
 * ready: Cloudflare answers `INSTANCE_NOT_READY`. A remote command that
 * exits 255 that quickly is run again too.
 */
export type ConnectRetry = { quickMs: number; forMs: number; waitMs: number };

const CONNECT_RETRY: ConnectRetry = { quickMs: 5_000, forMs: 30_000, waitMs: 3_000 };

/**
 * Connects to an instance with `access`, and resolves with the command's exit
 * code:
 * 1. Prints the notes on what the instance couldn't restore.
 * 2. Runs `access.argv` attached to the terminal, renewing the lease meanwhile.
 *    If the command fails to connect straight away, it runs it again, as
 *    `ConnectRetry` says. If the instance no longer has the lease, it ends the
 *    command and says that the session was detached.
 * 3. Releases the lease when the command exits, unless it had lapsed.
 */
export const connect = async (access: ShellAccess, { renew, release }: LeaseCalls, retry = CONNECT_RETRY) => {
  for (const note of access.notes ?? []) console.error(`${mark(err, "warning")}${err("yellow", "Note:")} ${note}`);
  const detach = new AbortController();
  const keeper = keepLease(access, renew, (status) => {
    const why =
      status === 410
        ? "The instance no longer has this connection's lease, because it lapsed."
        : "The hub no longer renews this connection's lease, because its lease token expired or a role no longer allows it.";
    console.error();
    printProblem(`${why} Factory detached the session. Run the command again to connect again.`);
    detach.abort();
  });
  let code: number;
  try {
    const first = Date.now();
    for (;;) {
      const started = Date.now();
      code = await runAttached(access.argv, access.env, detach.signal);
      const quick = Date.now() - started < retry.quickMs;
      if (code !== 255 || !quick || detach.signal.aborted || Date.now() - first >= retry.forMs) break;
      printProblem("The connection failed as it started, which happens while a woken instance starts taking connections. Trying again…", "warning");
      await new Promise((resolve) => setTimeout(resolve, retry.waitMs));
    }
  } finally {
    await keeper.stop();
    if (!detach.signal.aborted) {
      await release(access.lease).catch((error) =>
        printProblem(`Couldn't release the lease, so the instance stays awake until it lapses: ${error instanceof Error ? error.message : error}`, "warning"),
      );
    }
  }
  return code;
};

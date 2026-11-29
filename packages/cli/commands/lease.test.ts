import assert from "node:assert/strict";
import { test } from "node:test";
import { connect, exitCode, keepLease, MIN_RENEW_MS, renewDelay, runAttached } from "./lease.ts";

const MINUTE = 60_000;

test("a renewal waits half the time left, and at least MIN_RENEW_MS", () => {
  assert.equal(renewDelay(5 * MINUTE, 0), 2.5 * MINUTE);
  assert.equal(renewDelay(1000, 0), MIN_RENEW_MS);
  assert.equal(renewDelay(0, 1000), MIN_RENEW_MS);
});

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

test("keepLease renews before the lease lapses, takes each answer's lease, and stops", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const renewed: string[] = [];
  let n = 0;
  const keeper = keepLease({ lease: "l0", leaseUntil: 5 * MINUTE }, async (lease) => {
    renewed.push(lease);
    n++;
    return { lease: `l${n}`, leaseUntil: Date.now() + 5 * MINUTE };
  });
  t.mock.timers.tick(2.5 * MINUTE - 1);
  await flush();
  assert.deepEqual(renewed, []);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(renewed, ["l0"]);
  assert.equal(keeper.lease, "l1");
  t.mock.timers.tick(2.5 * MINUTE);
  await flush();
  assert.deepEqual(renewed, ["l0", "l1"]);
  await keeper.stop();
  t.mock.timers.tick(10 * MINUTE);
  await flush();
  assert.deepEqual(renewed, ["l0", "l1"]);
  assert.equal(keeper.lease, "l2");
});

test("keepLease retries a failed renewal sooner, and warns", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const at: number[] = [];
  const warnings: string[] = [];
  let fail = true;
  const keeper = keepLease(
    { lease: "l0", leaseUntil: 5 * MINUTE },
    async (lease) => {
      at.push(Date.now());
      if (fail) throw new Error("the hub is down");
      return { lease, leaseUntil: Date.now() + 5 * MINUTE };
    },
    (message) => warnings.push(message),
  );
  t.mock.timers.tick(2.5 * MINUTE);
  await flush();
  assert.deepEqual(at, [2.5 * MINUTE]);
  assert.match(warnings[0]!, /Couldn't renew the lease: the hub is down\. Trying again\./);
  // Half of the 2.5 minutes left.
  fail = false;
  t.mock.timers.tick(1.25 * MINUTE);
  await flush();
  assert.deepEqual(at, [2.5 * MINUTE, 3.75 * MINUTE]);
  assert.equal(warnings.length, 1);
  await keeper.stop();
});

test("stop waits for a renewal in flight", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  let finish!: () => void;
  const keeper = keepLease({ lease: "l0", leaseUntil: 5 * MINUTE }, () =>
    new Promise((resolve) => {
      finish = () => resolve({ lease: "l1", leaseUntil: 10 * MINUTE });
    }),
  );
  t.mock.timers.tick(2.5 * MINUTE);
  let stopped = false;
  const stopping = keeper.stop().then(() => {
    stopped = true;
  });
  await flush();
  assert.equal(stopped, false);
  finish();
  await stopping;
  assert.equal(keeper.lease, "l1");
});

test("a command killed by a signal exits as a shell reports it", () => {
  assert.equal(exitCode(0, null), 0);
  assert.equal(exitCode(3, null), 3);
  assert.equal(exitCode(null, "SIGINT"), 130);
  assert.equal(exitCode(null, "SIGTERM"), 143);
});

test("runAttached adds env, and resolves with the command's exit code", async () => {
  assert.equal(await runAttached([process.execPath, "-e", "process.exit(Number(process.env.CODE))"], { CODE: "7" }), 7);
  await assert.rejects(runAttached(["factory-no-such-program"]), /needs factory-no-such-program, which isn't on your PATH/);
  await assert.rejects(runAttached([]), /no command/);
});

test("connect releases the lease when the command exits, and when it can't start", async () => {
  const released: string[] = [];
  const renew = async () => assert.fail("no renewal in time");
  const access = { argv: [process.execPath, "-e", "process.exit(3)"], lease: "l0", leaseUntil: Date.now() + 5 * MINUTE };
  assert.equal(await connect(access, renew, async (lease) => released.push(lease)), 3);
  await assert.rejects(connect({ ...access, argv: ["factory-no-such-program"] }, renew, async (lease) => released.push(lease)));
  assert.deepEqual(released, ["l0", "l0"]);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { connect, exitCode, keepLease, MIN_RENEW_MS, renewDelay, runAttached } from "./lease.ts";
import { HubError } from "./operator.ts";

const MINUTE = 60_000;

test("a renewal waits half the time left, and at least MIN_RENEW_MS", () => {
  assert.equal(renewDelay(5 * MINUTE, 0), 2.5 * MINUTE);
  assert.equal(renewDelay(1000, 0), MIN_RENEW_MS);
  assert.equal(renewDelay(0, 1000), MIN_RENEW_MS);
});

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

test("keepLease renews the same lease before it lapses, and stops", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const renewed: string[] = [];
  const keeper = keepLease(
    { lease: "l0", leaseMs: 5 * MINUTE },
    async (lease) => {
      renewed.push(lease);
      return { leaseMs: 5 * MINUTE };
    },
    () => assert.fail("not lapsed"),
  );
  t.mock.timers.tick(2.5 * MINUTE - 1);
  await flush();
  assert.deepEqual(renewed, []);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(renewed, ["l0"]);
  t.mock.timers.tick(2.5 * MINUTE);
  await flush();
  assert.deepEqual(renewed, ["l0", "l0"]);
  await keeper.stop();
  t.mock.timers.tick(10 * MINUTE);
  await flush();
  assert.deepEqual(renewed, ["l0", "l0"]);
});

test("keepLease counts each lease's length from when the answer arrives, whatever the hub's clock says", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 * MINUTE });
  const at: number[] = [];
  const keeper = keepLease(
    { lease: "l0", leaseMs: 4 * MINUTE },
    async () => {
      at.push(Date.now());
      return { leaseMs: 4 * MINUTE };
    },
    () => assert.fail("not lapsed"),
  );
  t.mock.timers.tick(2 * MINUTE);
  await flush();
  assert.deepEqual(at, [1_000_002 * MINUTE]);
  await keeper.stop();
});

for (const status of [410, 401, 403]) {
  test(`keepLease stops, and calls lapsed with the status, when the hub answers ${status}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
    let tries = 0;
    const lapsed: number[] = [];
    const keeper = keepLease(
      { lease: "l0", leaseMs: 5 * MINUTE },
      async () => {
        tries++;
        throw new HubError("gone", status);
      },
      (answered) => lapsed.push(answered),
      () => assert.fail("no warning"),
    );
    t.mock.timers.tick(2.5 * MINUTE);
    await flush();
    t.mock.timers.tick(10 * MINUTE);
    await flush();
    assert.equal(tries, 1);
    assert.deepEqual(lapsed, [status]);
    await keeper.stop();
  });
}

test("keepLease retries a failed renewal sooner, and warns", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const at: number[] = [];
  const warnings: string[] = [];
  let fail = true;
  const keeper = keepLease(
    { lease: "l0", leaseMs: 5 * MINUTE },
    async () => {
      at.push(Date.now());
      if (fail) throw new Error("the hub is down");
      return { leaseMs: 5 * MINUTE };
    },
    () => assert.fail("not lapsed"),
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
  const keeper = keepLease(
    { lease: "l0", leaseMs: 5 * MINUTE },
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ leaseMs: 10 * MINUTE });
      }),
    () => {},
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
  const access = { argv: [process.execPath, "-e", "process.exit(3)"], lease: "l0", leaseMs: 5 * MINUTE };
  const release = async (lease: string) => released.push(lease);
  assert.equal(await connect(access, { renew, release }), 3);
  await assert.rejects(connect({ ...access, argv: ["factory-no-such-program"] }, { renew, release }));
  assert.deepEqual(released, ["l0", "l0"]);
});

test("runAttached ends the command when its signal aborts", async () => {
  const end = new AbortController();
  const running = runAttached([process.execPath, "-e", "setTimeout(() => {}, 60_000)"], {}, end.signal);
  setTimeout(() => end.abort(), 100);
  assert.equal(await running, 143);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { age, parseChoice, parseResumeArgs, parseSshArgs } from "./container.ts";

test("ssh takes its flags, and the command after --", () => {
  assert.deepEqual(parseSshArgs([]), {});
  assert.deepEqual(
    parseSshArgs(["--repo", "acme/web", "--container", "dev", "--branch", "feature/login", "--hub", "https://router.test"]),
    { repo: "acme/web", container: "dev", branch: "feature/login", hub: "https://router.test" },
  );
  assert.deepEqual(parseSshArgs(["--conversation", "c1", "--", "ls", "--all", "-l"]), { conversation: "c1", command: ["ls", "--all", "-l"] });
});

test("ssh refuses --branch with --conversation, unknown flags, missing values and positionals", () => {
  assert.throws(() => parseSshArgs(["--branch", "main", "--conversation", "c1"]), /not both/);
  assert.throws(() => parseSshArgs(["--name", "x"]), /--name isn't a flag/);
  assert.throws(() => parseSshArgs(["--branch"]), /--branch needs a value/);
  assert.throws(() => parseSshArgs(["--branch", "--repo", "a/b"]), /--branch needs a value/);
  assert.throws(() => parseSshArgs(["--repo", "a/b", "--repo", "c/d"]), /given twice/);
  assert.throws(() => parseSshArgs(["ls"]), /doesn't take ls/);
  assert.throws(() => parseSshArgs(["--"]), /Give a command after --/);
});

test("resume takes one session and its flags", () => {
  assert.deepEqual(parseResumeArgs([]), {});
  assert.deepEqual(parseResumeArgs(["k7m2q9", "--repo", "acme/web"]), { session: "k7m2q9", repo: "acme/web" });
  assert.deepEqual(parseResumeArgs(["--hub", "https://router.test", "https://router.test/s/k7m2q9"]), {
    hub: "https://router.test",
    session: "https://router.test/s/k7m2q9",
  });
  assert.throws(() => parseResumeArgs(["a", "b"]), /doesn't take b/);
  assert.throws(() => parseResumeArgs(["--branch", "main"]), /--branch isn't a flag/);
});

test("a choice is a number from 1 to the count", () => {
  assert.equal(parseChoice("1", 3), 0);
  assert.equal(parseChoice(" 3\n", 3), 2);
  assert.equal(parseChoice("0", 3), undefined);
  assert.equal(parseChoice("4", 3), undefined);
  assert.equal(parseChoice("1.5", 3), undefined);
  assert.equal(parseChoice("", 3), undefined);
  assert.equal(parseChoice("two", 3), undefined);
});

test("the session picker says how long ago each session's last run was", () => {
  const now = 100 * 24 * 60 * 60_000;
  assert.equal(age(now - 10_000, now), "just now");
  assert.equal(age(now - 5 * 60_000, now), "5m ago");
  assert.equal(age(now - 3 * 60 * 60_000, now), "3h ago");
  assert.equal(age(now - 3 * 24 * 60 * 60_000, now), "3d ago");
});

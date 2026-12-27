import assert from "node:assert/strict";
import { test } from "node:test";
import { describeJobs, parseJobsArgs } from "./jobs.ts";

test("pause and resume take a repo, an issue and a hub, and refuse anything that isn't an issue's number", () => {
  assert.deepEqual(parseJobsArgs(["--repo", "acme/api", "--issue", "277", "--hub", "https://hub"]), { repo: "acme/api", issue: 277, hub: "https://hub" });
  assert.deepEqual(parseJobsArgs([]), {});
  // A mistyped issue must not pause the whole repo.
  for (const args of [["--issue", "#277"], ["--issue", "0"], ["--issue"], ["277"], ["--isue", "277"]]) assert.throws(() => parseJobsArgs(args));
});

test("the output says what a pause waits for, and which jobs a resume leaves paused", () => {
  const job = { issue: 7, name: "change", paused: true, running: [], locks: [] };
  assert.deepEqual(describeJobs("pause", "acme/api", undefined, [{ ...job, running: ["builder"], locks: ["jobs"] }, { ...job, issue: 8 }]), [
    "Paused the jobs of acme/api. Jobs that are queued later wait too.",
    "  #7 change: builder will finish first; it keeps the lock jobs, which other jobs can be waiting for",
    "  #8 change",
  ]);
  assert.match(describeJobs("resume", "acme/api", 7, [job])[1]!, /still paused, since its repository is paused/);
  assert.match(describeJobs("resume", "acme/api", undefined, [job])[1]!, /still paused, since its issue is paused/);
  assert.deepEqual(describeJobs("resume", "acme/api", 7, []), ["Resumed the jobs of acme/api#7.", "  No jobs are queued or running there now."]);
});

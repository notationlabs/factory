import { type StepRunner, workflow } from "@notation/durable";
import { type CommandResult, edit, lock, review, type Review, run } from "@notation/factory/steps";
import * as github from "@notation/factory-github/steps";

const builder = { id: "builder" };
const reviewer = { id: "reviewer" };
const CHECKS = ["ci"];
const MAX_ROUNDS = 4;

type Job = { repo: string; issue: { number: number; title: string; body: string | null } };

export default workflow<Job, string>(async function* (step) {
  let pull: github.PullRequest | undefined;
  let findings: string | undefined;

  for (let round = 1; round <= MAX_ROUNDS; round++) {
    // Four jobs build at once. A job gives up its place when its pull request is open.
    pull = yield* lock(step, `build:${round}`, { name: "build", limit: 4 }, async function* () {
      const main = yield* github.base(step, `main:${round}`);
      const change = yield* edit(step, `edit:${round}`, builder, { at: pull ?? main, base: main, context: { findings } });
      return yield* github.publish(step, `publish:${round}`, change);
    });

    const [checks, live, opinion] = yield* step.all(`test:${round}`, [
      github.checks(step, `checks:${round}`, pull, CHECKS),
      run(step, `live:${round}`, "npm run test:live", { at: pull }),
      review(step, `review:${round}`, reviewer, { at: pull }),
    ]);
    findings = problems(checks, live, opinion);
    if (findings) continue;

    // One job at a time merges. A problem ends the turn, so the repair doesn't hold up the other jobs.
    const candidate = pull;
    findings = yield* lock(step, `merge:${round}`, { name: "merge" }, () => land(step, round, candidate, checks, [live, opinion]));
    if (!findings) return `It merged #${pull.number}.`;
  }
  throw new Error(`The change was not ready after ${MAX_ROUNDS} rounds. ${findings}`);
});

/** Merges the pull request, or resolves to what the builder has to repair. */
async function* land(
  step: StepRunner, round: number, pull: github.PullRequest, checks: github.CheckResults, approvals: (Review | CommandResult)[],
): AsyncGenerator<any, string | undefined> {
  for (let attempt = 1; ; attempt++) {
    const key = `${round}:${attempt}`;
    const main = yield* github.base(step, `latest:${key}`);
    if (main.sha !== pull.base) {
      const updated = yield* github.update(step, `update:${key}`, pull, main);
      if (updated.status === "conflict") return "The change conflicts with the default branch.";
      pull = updated.pull;
      // The review and the live tests still count, because the merge had no conflict.
      checks = yield* github.checks(step, `recheck:${key}`, pull, CHECKS);
      if (checks.conflict || checks.failed.length) return problems(checks);
    }
    if (yield* github.merge(step, `merge:${key}`, pull, [checks, ...approvals])) return;
  }
}

const problems = (checks: github.CheckResults, live?: CommandResult, opinion?: Review) => [
  ...(checks.conflict ? ["The change conflicts with the default branch."] : []),
  ...checks.failed.map((name) => `The check ${name} failed.`),
  ...(live && live.code !== 0 ? [`The live tests failed. ${live.stderr}`] : []),
  ...(opinion && opinion.verdict !== "approved" ? [opinion.summary] : []),
].join("\n") || undefined;

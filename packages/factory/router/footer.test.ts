import assert from "node:assert/strict";
import { test } from "node:test";
import { replyFooter } from "./footer.ts";

const session = {
  id: "k7m2q9",
  repo: "acme/api",
  conversation: "c1",
  agent: "coder",
  container: "dev",
  instance: "worktree:feature/login",
};

test("the footer has a summary line, and a table of everything the router and the run report", () => {
  const footer = replyFooter({
    session,
    agent: { runtime: "claude", model: "opus", effort: "high" },
    mention: "@factory",
    report: {
      runtime: "Claude Code",
      model: "claude-opus-5-5",
      commit: "3f9c2ab1234567",
      ms: 252_000,
      stats: { modelName: "Opus 5.5", version: "2.1.332", contextUsed: 76_000, contextWindow: 200_000, turns: 18, costUsd: 0.84 },
    },
    resume: "https://router.test/s/k7m2q9",
  });
  assert.equal(
    footer,
    `<details>
<summary><sub>Opus 5.5 • <code>feature/login</code> • 62% context left</sub></summary>

| | |
| --- | --- |
| Agent | \`@factory\`, on Claude Code 2.1.332 |
| Model | \`claude-opus-5-5\`, effort high |
| Worktree | \`feature/login\` at \`3f9c2ab\` |
| Context | 76k of 200k tokens used, 62% left |
| Run | 4m 12s, 18 turns, $0.84 |
| Container | \`dev\`, instance \`worktree:feature/login\` |
| Session ID | \`k7m2q9\` |
| Resume | \`factory container resume https://router.test/s/k7m2q9\` |

</details>`,
  );
});

test("the footer leaves out the rows and summary parts that nothing reports", () => {
  const footer = replyFooter({ session: { ...session, instance: "scratch:c1" } });
  assert.equal(
    footer,
    `<details>
<summary><sub><code>scratch</code></sub></summary>

| | |
| --- | --- |
| Agent | \`coder\` |
| Worktree | \`scratch\` |
| Container | \`dev\`, instance \`scratch:c1\` |
| Session ID | \`k7m2q9\` |

</details>`,
  );
});

test("the footer keeps the runner's text from closing its code spans or cells", () => {
  const footer = replyFooter({ session, report: { runtime: "Evil | </details>", model: "m`x", stats: { turns: 1 } } });
  assert.match(footer, /\| Agent \| `coder`, on Evil \/details \|/);
  assert.match(footer, /\| Model \| `mx` \|/);
  assert.match(footer, /\| Run \| 1 turn \|/);
});

test("the footer's text outside code spans can't mention anyone or make a link", () => {
  const footer = replyFooter({
    session,
    report: { runtime: "@team [x](https://evil.test)", model: "@m", stats: { modelName: "[Opus](https://evil.test) @alice", version: "@v1" } },
  });
  assert.match(footer, /<summary><sub>Opus\(https:\/\/evil\.test\) alice • /);
  assert.match(footer, /\| Agent \| `coder`, on team x\(https:\/\/evil\.test\) v1 \|/);
  assert.match(footer, /\| Model \| `@m` \|/);
});

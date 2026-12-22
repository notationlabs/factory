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

test("the footer is a collapsed table of everything the router and the run report", () => {
  const footer = replyFooter({
    session,
    agent: { runtime: "claude", model: "opus", effort: "high" },
    mention: "@factory",
    report: {
      runtime: "Claude Code",
      model: "claude-opus-5-5",
      commit: "3f9c2ab1234567",
      ms: 252_000,
      stats: { version: "2.1.332", contextUsed: 76_000, contextWindow: 200_000, turns: 18, costUsd: 0.84 },
    },
    resume: "https://router.test/s/k7m2q9",
    ssh: { container: false },
  });
  assert.equal(
    footer,
    `<details>
<summary>•••</summary>
<br />

| Agent | \`@factory\` |
| --- | --- |
| Harness | Claude Code 2.1.332 |
| Model | claude-opus-5-5 |
| Effort | High |
| Worktree | feature/login |
| Commit | 3f9c2ab |
| Context | 76k of 200k tokens used, 62% left |
| Run | 4m 12s, 18 turns, $0.84 |
| Container | dev |
| Instance | worktree:feature/login |
| Session ID | k7m2q9 |
| Resume | \`factory container resume https://router.test/s/k7m2q9\` |
| SSH | \`factory container ssh --repo acme/api --branch feature/login\` |

</details>`,
  );
});

test("the footer leaves out the rows that nothing reports", () => {
  const footer = replyFooter({ session: { ...session, instance: "scratch:c1" } });
  assert.equal(
    footer,
    `<details>
<summary>•••</summary>
<br />

| Agent | \`coder\` |
| --- | --- |
| Worktree | scratch |
| Container | dev |
| Instance | scratch:c1 |
| Session ID | k7m2q9 |

</details>`,
  );
});

test("the SSH command names a scratch worktree's conversation, quoted, and the container when the outpost has several", () => {
  const footer = replyFooter({
    session: { ...session, conversation: "github:acme/api#42", instance: "scratch:github:acme/api#42" },
    ssh: { container: true },
  });
  assert.match(footer, /\| SSH \| `factory container ssh --repo acme\/api --container dev --conversation 'github:acme\/api#42'` \|/);
});

test("the footer keeps the runner's text from closing its code spans or cells", () => {
  const footer = replyFooter({ session, report: { runtime: "Evil | </details>", model: "m`x", stats: { turns: 1 } } });
  assert.match(footer, /\| Harness \| Evil \/details \|/);
  assert.match(footer, /\| Model \| mx \|/);
  assert.match(footer, /\| Run \| 1 turn \|/);
});

test("the footer's text outside code spans can't mention anyone or make a link", () => {
  const footer = replyFooter({
    session,
    report: { runtime: "@team [x](https://evil.test)", model: "@m", stats: { version: "@v1" } },
  });
  assert.match(footer, /\| Harness \| team x\(https:\/\/evil\.test\) v1 \|/);
  assert.match(footer, /\| Model \| m \|/);
});

test("the footer shows the CLI's model and effort when the agent leaves both unset", () => {
  const footer = replyFooter({ session, agent: { runtime: "codex" }, report: { model: "selected", effort: "high" } });
  assert.ok(footer?.includes("| Model | selected |"));
  assert.ok(footer?.includes("| Effort | High |"));
});

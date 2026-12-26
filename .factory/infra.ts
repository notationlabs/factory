import { Container, Job, Trigger } from "@notation/factory";
import * as claude from "@notation/factory-claude";
import * as codex from "@notation/factory-codex";
import * as cursor from "@notation/factory-cursor";
import * as droid from "@notation/factory-droid";
import * as github from "@notation/factory-github";

const gh = github.Connection.get("gh").channel({ id: "issues" });

const code = new github.Policy("code", {
  permissions: { contents: "write", pull_requests: "write" },
});

const dev = new Container("dev", {
  image: "./Dockerfile",
  runtimes: [claude.runtime, codex.runtime, cursor.runtime, droid.runtime],
  policies: [code],
});

const claudeCoder = new claude.Agent("claude-coder", {
  model: "claude-opus-5-5",
  effort: "medium",
});

const droidCoder = new droid.Agent("droid-coder", {
  model: "claude-opus-5-5",
  effort: "medium",
});

const cursorCoder = new cursor.Agent("cursor-coder", {
  model: "grok-4.7-medium-fast",
});

const codexCoder = new codex.Agent("codex-coder", {
  effort: "medium",
});

const agents = { claude: claudeCoder, codex: codexCoder, droid: droidCoder, cursor: cursorCoder };

for (const [name, agent] of Object.entries(agents)) {
  const mention = `@${name}`;
  const worktree = (event: { issue: { number: number } }) => `issue-${event.issue.number}`;
  new Trigger(`${name}-mention`, {
    event: gh.issueComment({ actions: ["created", "edited"], mention, from: github.collaborators() }),
    worktree,
    agent,
    container: dev,
  });
  new Trigger(`${name}-issue`, {
    event: gh.issue({ actions: ["opened", "edited"], mention, from: github.collaborators() }),
    worktree,
    agent,
    container: dev,
  });
}

const readmeAgent = (role: string) => new claude.Agent(`readme-${role}`, {
  model: "claude-opus-5-5",
  effort: "medium",
  systemPrompt: `./prompts/readme-${role}.md`,
});

new Job("readme", {
  event: gh.issue({ labels: ["factory:readme"], from: github.collaborators() }),
  container: dev,
  workflow: (node) => {
    const build = node("build", { agent: readmeAgent("build") });
    const review = node("review", [build], { agent: readmeAgent("review") });
    const test = node("test", [build], {
      agent: readmeAgent("test"),
      check: 'node "$FACTORY_BASE_DIR/.factory/check-readme.mjs"',
    });
    return node("sign-off", [review, test], { agent: readmeAgent("sign-off") });
  },
});

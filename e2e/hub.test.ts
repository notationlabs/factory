import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { readServiceEvent, type RemoteChannel, type ServiceEvent } from "@notation/factory/router";
import { channel, CHANNEL_SECRETS, CHANNEL_VALUES } from "@notation/factory-github/router";
import { fakeClaude } from "./fakes/claude.ts";
import { FakeCloudflare } from "./fakes/cloudflare.ts";
import { FakeGithub } from "./fakes/github.ts";

// Runs a hub and an outpost on this machine, from GitHub's webhooks to the
// agent's replies. The router, the GitHub channel, the deployer, the runner
// and git are real. GitHub's API, Cloudflare and the `claude` command are fakes.

const REPO = "acme/api";
const ROOT_KEY = "root-key";
/** How long a step may take. A busy machine can take many times longer than a quiet one. */
const WAIT_MS = 90_000;

const INFRA = `
import { Container, Policy, Trigger } from "@notation/factory";
import * as claude from "@notation/factory-claude";
import * as github from "@notation/factory-github";

const issues = github.Connection.get("gh").channel({ id: "issues" });
const code = new github.Policy("code", { permissions: { contents: "write" } });
const dev = new Container("dev", { runtimes: [claude.runtime], policies: [code] });
const coder = new claude.Agent("coder", { model: "claude-opus-5-5" });

new Trigger("mention", {
  event: issues.issueComment({ actions: ["created"], mention: "@claude", from: github.collaborators() }),
  worktree: (event: { issue: { number: number } }) => \`issue-\${event.issue.number}\`,
  agent: coder,
  container: dev,
});
`;

const root = mkdtempSync(join(tmpdir(), "factory-e2e-"));
const remotes = join(root, "remotes");
const calls = join(root, "claude");
const work = join(root, "work");
const github = new FakeGithub({ remotes, rootKey: ROOT_KEY, roles: { alice: "write", mallory: "read" } });
const events: (ServiceEvent | undefined)[] = [];
const realFetch = globalThis.fetch;
let hub: FakeCloudflare;

const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: work, stdio: "pipe" });

/** Commits the outpost, pushes it, and sends GitHub's webhook for the push. */
const pushOutpost = async (infra?: string) => {
  if (infra !== undefined) writeFileSync(join(work, ".factory", "infra.ts"), infra);
  git("add", ".");
  git("commit", "-q", "-m", "outpost");
  git("push", "-q", "origin", "main");
  return deliver(github.push(REPO));
};

const deliver = async (webhook: ReturnType<FakeGithub["webhook"]>) => {
  const response = await fetch(`${hub.url}/webhook/github/gh`, await webhook);
  assert.ok(response.ok, `${response.status}: ${await response.clone().text()}`);
  return response.json();
};

const until = async <T>(what: string, check: () => T | undefined | false): Promise<T> => {
  for (const deadline = Date.now() + WAIT_MS; Date.now() < deadline; ) {
    if (hub.errors.length) throw hub.errors[0];
    const found = check();
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${what}.`);
};

/** The hub's comments on the issue, without the hidden marker that names the agent. */
const replies = (issue: number) =>
  github.issue(REPO, issue).comments.filter((c) => c.performed_via_github_app).map((c) => c.body.replace(/^<!--.*-->\n/, ""));

const agentCalls = () => readdirSync(root).filter((name) => /^claude\.\d+\.args$/.test(name)).length;

const status = () => JSON.parse(github.variables.get(`${REPO} FACTORY_STATUS`) ?? "{}");

before(async () => {
  const bin = join(root, "bin");
  const home = join(root, "home");
  for (const dir of [bin, home, join(root, "tmp"), join(remotes, "acme"), join(work, ".factory")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(bin, "claude"), fakeClaude(calls), { mode: 0o755 });
  writeFileSync(join(work, "README.md"), "# api\n");
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  execFileSync("git", ["clone", "-q", "--bare", work, join(remotes, `${REPO}.git`)]);
  git("remote", "add", "origin", join(remotes, `${REPO}.git`));

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    return new URL(request.url).hostname === "api.github.com" ? github.fetch(request) : realFetch(request);
  }) as typeof fetch;

  const secrets: Record<string, string> = { [CHANNEL_SECRETS.rootKey]: ROOT_KEY, [CHANNEL_SECRETS.privateKey]: github.app.privateKey };
  const values: Record<string, string> = { [CHANNEL_VALUES.appId]: github.app.id };
  hub = new FakeCloudflare({
    rootKey: ROOT_KEY,
    config: {
      connections: { "github/gh": { provider: "github", source: github.app.id, credentials: {}, channel: "CHANNEL_GH" } },
      codeHost: {
        provider: "github", connection: "gh", allow: [{ owner: "acme" }], issueRepos: [{ repo: "acme/docs", from: [{ owner: "acme", repo: "api" }] }],
      },
      services: { drafts: { binding: "DRAFTS", key: "DRAFTS_KEY" } },
    },
    channels: { CHANNEL_GH: channel({ secret: async (name) => secrets[name]!, value: (name) => values[name]! }) as unknown as RemoteChannel },
    services: {
      DRAFTS: {
        key: async () => "drafts-key",
        fetch: async (request) => (events.push(await readServiceEvent(request, "drafts-key")), new Response()),
      },
    },
    runnerPort: 20_000 + Math.floor(Math.random() * 20_000),
    container: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: home,
      FACTORY_DATA: join(root, "data"),
      FACTORY_TMP: join(root, "tmp"),
      // The runner clones from and pushes to github.com, which git finds here.
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: `url.${remotes}/.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://github.com/",
      GIT_CONFIG_KEY_1: "commit.gpgsign",
      GIT_CONFIG_VALUE_1: "false",
    },
  });
  await hub.start();
});

after(() => {
  hub?.stop();
  globalThis.fetch = realFetch;
  rmSync(root, { recursive: true, force: true, maxRetries: 10 });
});

test("a push to the default branch deploys the repo's outpost, and the repo's variable says so", async () => {
  await pushOutpost(INFRA);
  await until("the deploy", () => status().state);
  assert.equal(status().state, "deployed", status().error);
  assert.equal(status().ref, github.git(REPO, "rev-parse", "main"));
  assert.equal(hub.outposts.get(REPO)!.config.channels.issues!.scope, REPO);
});

test("a collaborator's mention runs the agent, which pushes a branch and replies on the issue", async () => {
  github.openIssue(REPO, 42, "alice", "Typo", "The README has a typo.");
  await deliver(github.comment(REPO, 42, "alice", "@claude fix the README"));
  const [comment] = github.issue(REPO, 42).comments;

  await until("the reply", () => replies(42).find((body) => body.startsWith("I fixed the README.")));
  assert.equal(replies(42).length, 1, "the agent's progress and its reply share a comment");
  assert.match(github.git(REPO, "show", "issue-42:README.md"), /fixed/);
  const prompt = readFileSync(`${calls}.1.prompt`, "utf8");
  assert.match(prompt, /The README has a typo\.[^]*@claude fix the README/);
  await until("the reaction's removal", () => comment!.reactions.size === 0);
});

test("the next comment resumes the agent's session, and gives it only the new message", async () => {
  await deliver(github.comment(REPO, 42, "alice", "@claude is it done?"));
  await until("the reply", () => replies(42).find((body) => body.startsWith("Nothing to do.")));
  assert.match(readFileSync(`${calls}.2.args`, "utf8"), /--resume session-issue-42/);
  const prompt = readFileSync(`${calls}.2.prompt`, "utf8");
  assert.match(prompt, /is it done\?/);
  assert.doesNotMatch(prompt, /has a typo/);
});

test("a mention by someone who can't push doesn't run the agent", async () => {
  const before = agentCalls();
  const { matches } = await deliver(github.comment(REPO, 42, "mallory", "@claude fix the README"));
  assert.deepEqual(matches, [{ trigger: "mention", author: { result: "denied" } }]);
  assert.equal(agentCalls(), before);
});

test("closing the issue tells the hub's service that the conversation ended", async () => {
  await deliver(github.closeIssue(REPO, 42, "alice"));
  const event = await until("the event", () => events[0]);
  assert.deepEqual([event.type, event.repo, event.conversation], ["conversation.ended", REPO, "github:acme/api#42"]);
});

test("an outpost that doesn't evaluate shows its error on the repo, and the last one keeps working", async () => {
  await pushOutpost(`${INFRA}\nthrow new Error("half done");\n`);
  await until("the failed deploy", () => status().state === "failed");
  assert.match(status().error, /half done/);
  assert.ok(hub.outposts.get(REPO)!.config.triggers.mention);
});

test("a labelled issue goes through review, repair, checks and sign-off on the merged commit", async () => {
  writeFileSync(join(work, ".factory/check.mjs"), `
import { readFileSync } from "node:fs";
const hasDetail = readFileSync("README.md", "utf8").includes("detail");
console.log(JSON.stringify([{ name: "live", status: hasDetail ? "passed" : "skipped" }]));
`);
  await pushOutpost(INFRA + `
import { Job } from "@notation/factory";
new Job("resource", {
  event: issues.issue({ labels: ["resource"], from: github.collaborators() }),
  container: dev,
  requiredChecks: ["integration-tests"],
  workflow: (node) => {
    const build = node("build", { agent: coder });
    const review = node("review", [build], { agent: coder });
    const check = node("test", [build], { agent: coder, check: 'node "$FACTORY_BASE_DIR/.factory/check.mjs"' });
    return node("sign", [review, check], { agent: coder });
  },
});`);
  await until("job deployment", () => status().ref === github.git(REPO, "rev-parse", "main"));
  assert.equal(status().state, "deployed", status().error);
  const label = (number: number, login: string, name = "resource") => {
    const issue = github.issue(REPO, number);
    issue.labels = [{ name }];
    return github.webhook("issues", {
      action: "labeled", issue, label: { name }, sender: { login, type: "User" },
      repository: { full_name: REPO, default_branch: "main" },
    });
  };
  github.openIssue(REPO, 44, "mallory", "Untrusted", "Do not run");
  github.openIssue(REPO, 45, "alice", "New resource", "Update README and add a large resource");
  assert.equal((await deliver(label(44, "alice"))).jobs, undefined);
  assert.equal((await deliver(label(45, "mallory"))).jobs, undefined);
  assert.equal((await deliver(label(45, "alice", "other"))).jobs, undefined);
  assert.deepEqual((await deliver(label(45, "alice"))).jobs, ["resource"]);
  assert.equal((await deliver(label(45, "alice"))).jobs, undefined);
  const notice = await until("job completion", () => replies(45)[0]);
  assert.match(notice, /merged/);
  const repairs = readdirSync(root).filter((file) => file.endsWith(".prompt") &&
    readFileSync(join(root, file), "utf8").includes("live skipped"));
  assert.equal(repairs.length, 1);
  assert.match(readFileSync(join(root, repairs[0]), "utf8"), /missing detail/);
  assert.equal(github.pulls.size, 1);
  assert.equal((await deliver(label(45, "alice"))).jobs, undefined);
  const [pull] = github.pulls.keys();
  assert.match(github.issue(REPO, pull).body, /Closes #45\s+ok/);
  const history = replies(pull);
  assert.equal(history.length, 2);
  assert.match(history[0], /missing detail/);
  assert.match(history[0], /skipped — live/);
  assert.match(history[1], /passed — live/);
  assert.match(history[1], /passed — integration-tests/);
  assert.match(history[1], /sign \(approved\)/);
  const head = github.git(REPO, "rev-parse", "main");
  assert.ok(notice.includes(head));
  assert.equal(github.git(REPO, "cat-file", "-s", "main:resource.txt"), "4194000");
  assert.equal(github.git(REPO, "show", "main:README.md"), "# api\nbuilt\ndetail");
  const signatures = readdirSync(root).filter((name) => name.endsWith(".args") &&
    readFileSync(join(root, name), "utf8").includes("You are the sign agent"));
  assert.equal(signatures.length, 1);
  const prompt = JSON.parse(readFileSync(join(root, signatures[0].replace(".args", ".prompt")), "utf8"));
  assert.deepEqual(prompt.passedChecks, ["integration-tests"]);
  assert.equal(prompt.candidate.head, head);
  assert.deepEqual(prompt.results.test.tests, [{ name: "live", status: "passed" }]);
});

test("a concurrent push forces a new review, then the next queued issue builds on the merge", async () => {
  const open = (number: number) => {
    github.openIssue(REPO, number, "alice", "More work", "Update README");
    const issue = github.issue(REPO, number);
    issue.labels = [{ name: "resource" }];
    return deliver(github.webhook("issues", {
      action: "opened", issue, sender: issue.user, repository: { full_name: REPO, default_branch: "main" },
    }));
  };
  github.beforeMerge = () => {
    delete github.beforeMerge;
    git("pull", "--ff-only", "origin", "main");
    writeFileSync(join(work, "concurrent"), "keep this");
    git("add", "concurrent");
    git("commit", "-qm", "Concurrent push");
    git("push", "-q", "origin", "main");
  };
  assert.deepEqual((await open(46)).jobs, ["resource"]);
  assert.deepEqual((await open(47)).jobs, ["resource"]);
  const first = await until("the repaired merge", () => replies(46)[0]);
  assert.match(first, /merged/);
  const second = await until("the next merge", () => replies(47)[0]);
  assert.match(second, /merged/);
  assert.equal(github.pulls.size, 3);
  assert.equal(github.git(REPO, "show", "main:concurrent"), "keep this");
  const prompts = readdirSync(root).filter((file) => file.endsWith(".args") &&
    readFileSync(join(root, file), "utf8").includes("You are the sign agent"))
    .map((file) => JSON.parse(readFileSync(join(root, file.replace(".args", ".prompt")), "utf8")));
  const checked = prompts.filter((prompt) => prompt.issue.number === 46);
  assert.equal(checked.length, 2);
  assert.notEqual(checked[0].base.sha, checked[1].base.sha);
  const last = prompts.find((prompt) => prompt.issue.number === 47);
  assert.ok(first.includes(last.base.sha));
  assert.ok(second.includes(last.candidate.head));
  assert.equal(last.candidate.head, github.git(REPO, "rev-parse", "main"));
});

test("a new label retries a stopped issue with its updated instructions", async () => {
  github.openIssue(REPO, 48, "alice", "New resource", "missing permission");
  const issue = github.issue(REPO, 48);
  issue.labels = [{ name: "resource" }];
  const label = () => github.webhook("issues", {
    action: "labeled", issue, label: issue.labels[0], sender: issue.user, repository: { full_name: REPO, default_branch: "main" },
  });
  const original = label();
  assert.deepEqual((await deliver(original)).jobs, ["resource"]);
  const stopped = await until("job stop", () => replies(48)[0]);
  assert.match(stopped, /stopped.*build was blocked on run .*missing permission/);
  issue.body = "Update README";
  assert.equal((await deliver(original)).jobs, undefined);
  assert.deepEqual((await deliver(label())).jobs, ["resource"]);
  assert.match(await until("retried merge", () => replies(48)[1]), /merged/);
  assert.equal((await deliver(label())).jobs, undefined);
});

test("two issues build at the same time, the second integrates the first's merge before its review, and both report notes in another repo", async () => {
  git("pull", "--ff-only", "origin", "main");
  const infra = readFileSync(join(work, ".factory/infra.ts"), "utf8");
  const [, options] = infra.match(/(  requiredChecks: [^]*\n  \},\n)\}\);/)!;
  await pushOutpost('import { reviewedPullRequest } from "@notation/factory/workflows";\n' +
    infra.replace(options, `  issueRepos: ["acme/docs"],\n  run: reviewedPullRequest({\n  maxParallel: 2,\n  followUp: { repo: "acme/docs", title: "Facts", notes: "What the docs miss." },\n${options}}),\n`));
  const base = github.git(REPO, "rev-parse", "main");
  await until("job deployment", () => status().ref === base);
  assert.equal(status().state, "deployed", status().error);
  const numbers = [50, 51];
  for (const number of numbers) {
    github.openIssue(REPO, number, "alice", "Parallel work", "Update README");
    const issue = github.issue(REPO, number);
    issue.labels = [{ name: "resource" }];
    assert.deepEqual((await deliver(github.webhook("issues", {
      action: "opened", issue, sender: issue.user, repository: { full_name: REPO, default_branch: "main" },
    }))).jobs, ["resource"]);
  }
  for (const number of numbers) assert.match(await until(`the merge of ${number}`, () => replies(number)[0]), /merged.*It created https:\/\/github.com\/acme\/docs\/issues\/\d+\./);
  const created = github.created("acme/docs");
  assert.equal(created.length, 2);
  for (const { title, body } of created) {
    assert.match(title, /^Facts \(acme\/api#\d+\)$/);
    assert.match(body, /From https:\/\/github.com\/acme\/api\/pull\/\d+, which a job made for https:\/\/github.com\/acme\/api\/issues\/5[01]\.[^]*Ask @&#8203;alice about #&#8203;1\.$/);
  }

  const runs = (agent: string) => readdirSync(root).filter((file) => file.endsWith(".args") &&
    readFileSync(join(root, file), "utf8").includes(`You are the ${agent} agent`))
    .map((file) => JSON.parse(readFileSync(join(root, file.replace(".args", ".prompt")), "utf8")))
    .filter((prompt) => numbers.includes(prompt.issue.number));
  const firstBuilds = runs("build").filter((prompt) => !prompt.candidate);
  assert.deepEqual(firstBuilds.map((prompt) => prompt.base.sha), [base, base]);
  const signed = runs("sign").sort((a, b) => Number(b.base.sha === base) - Number(a.base.sha === base));
  assert.equal(signed.length, 2, "no review was repeated");
  assert.equal(signed[1].base.sha, signed[0].candidate.head);
  assert.equal(signed[1].candidate.head, github.git(REPO, "rev-parse", "main"));
});

test("the workflow in the docs builds, tests, repairs and merges an issue", async () => {
  git("pull", "--ff-only", "origin", "main");
  const [, infra] = readFileSync(new URL("../docs/core/jobs.md", import.meta.url), "utf8").match(/```ts \[\.factory\/infra\.ts\]\n([^]*?)```/)!;
  mkdirSync(join(work, ".factory/prompts"), { recursive: true });
  for (const name of ["builder", "reviewer"]) writeFileSync(join(work, `.factory/prompts/${name}.md`), "Do your work.");
  writeFileSync(join(work, "package.json"), JSON.stringify({ scripts: { test: "grep -q detail README.md" } }));
  writeFileSync(join(work, "README.md"), "# api\n");
  await pushOutpost(infra);
  const base = github.git(REPO, "rev-parse", "main");
  await until("job deployment", () => status().ref === base);
  assert.equal(status().state, "deployed", status().error);

  github.openIssue(REPO, 60, "alice", "Describe the API", "Update README");
  const issue = github.issue(REPO, 60);
  issue.labels = [{ name: "build" }];
  const { jobs } = await deliver(github.webhook("issues", {
    action: "opened", issue, sender: issue.user, repository: { full_name: REPO, default_branch: "main" },
  }));
  assert.deepEqual(jobs, ["feature"]);
  const notice = await until("job completion", () => replies(60)[0]);
  const pull = [...github.pulls.keys()].at(-1)!;
  assert.equal(notice, `Job **feature** finished. It merged #${pull}.`);
  assert.equal(github.git(REPO, "show", "main:README.md"), "# api\nbuilt\ndetail");
  const repair = readdirSync(root).filter((file) => file.endsWith(".prompt")).map((file) => readFileSync(join(root, file), "utf8"))
    .find((prompt) => prompt.includes('"findings":"missing detail"'))!;
  assert.equal(JSON.parse(repair).tests.code, 1);
});

test("an issue opened with the pause label waits until the label is removed, and then merges", async () => {
  git("pull", "--ff-only", "origin", "main");
  writeFileSync(join(work, "README.md"), "# api\n");
  const infra = readFileSync(join(work, ".factory/infra.ts"), "utf8");
  await pushOutpost(infra.replace("  container: dev,\n  run:", `  container: dev,
  pause: issues.issue({ actions: ["labeled"], labels: ["paused"], from: github.collaborators() }),
  resume: issues.issue({ actions: ["unlabeled"], labels: ["paused"], from: github.collaborators() }),
  run:`));
  await until("job deployment", () => status().ref === github.git(REPO, "rev-parse", "main"));
  assert.equal(status().state, "deployed", status().error);
  assert.ok(hub.outposts.get(REPO)!.config.jobs!.feature!.pause);

  github.openIssue(REPO, 61, "alice", "Describe the API", "Update README");
  const issue = github.issue(REPO, 61);
  const send = (action: string, label?: string, login = "alice") => deliver(github.webhook("issues", {
    action, issue, ...(label && { label: { name: label } }), sender: { login, type: "User" }, repository: { full_name: REPO, default_branch: "main" },
  }));
  const calls = agentCalls();
  // GitHub sends the labels of a new issue in events of their own, after the first one.
  issue.labels = [{ name: "build" }, { name: "paused" }];
  assert.deepEqual((await send("opened")).jobs, ["feature"]);
  assert.deepEqual((await send("labeled", "paused")).paused, ["feature"]);
  issue.labels = [{ name: "build" }];
  assert.equal((await send("unlabeled", "paused", "mallory")).resumed, undefined);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(agentCalls(), calls);
  assert.deepEqual((await send("unlabeled", "paused")).resumed, ["feature"]);
  assert.match(await until("job completion", () => replies(61)[0]), /merged/);
});

test("the steps of a job run in the containers that they name", async () => {
  git("pull", "--ff-only", "origin", "main");
  await pushOutpost(`${INFRA}
import { Job } from "@notation/factory";
const tools = new Container("tools", { files: { "~/tools.json": { from: "tools" } } });
new Job("containers", {
  event: issues.issue({ labels: ["containers"], from: github.collaborators() }),
  container: dev,
  run: async ({ exec }) => {
    const [own, other] = await Promise.all([exec("true"), exec('cat "$HOME/tools.json"', { name: "live", container: tools })]);
    return own.code + other.stdout;
  },
});`);
  await until("job deployment", () => status().ref === github.git(REPO, "rev-parse", "main"));
  assert.equal(status().state, "deployed", status().error);
  github.openIssue(REPO, 62, "alice", "Use containers", "");
  const issue = github.issue(REPO, 62);
  issue.labels = [{ name: "containers" }];
  await deliver(github.webhook("issues", { action: "opened", issue, sender: issue.user, repository: { full_name: REPO, default_branch: "main" } }));
  assert.match(await until("job completion", () => replies(62)[0]), /finished\. 0\{\s*"from": "tools"\s*\}/);
  const runs = hub.runs.filter(({ trigger }) => trigger === "containers").map(({ container, job }) => [job!.name, container]);
  assert.deepEqual(runs.sort(), [["exec", "dev"], ["live", "tools"]]);
});

test("Factory's own README job rejects an extra file before sign-off and merges the repair", async () => {
  git("pull", "--ff-only", "origin", "main");
  cpSync(new URL("../.factory/", import.meta.url), join(work, ".factory"), { recursive: true });
  writeFileSync(join(work, "README.md"), "# api\n\ndetail\n");
  await pushOutpost();
  const base = github.git(REPO, "rev-parse", "main");
  await until("README job deployment", () => status().ref === base);
  assert.equal(status().state, "deployed", status().error);

  github.openIssue(REPO, 49, "alice", "Update README", "Do not include an extra file.");
  const issue = github.issue(REPO, 49);
  issue.labels = [{ name: "factory:readme" }];
  const { jobs } = await deliver(github.webhook("issues", {
    action: "labeled", issue, label: issue.labels[0], sender: issue.user, repository: { full_name: REPO, default_branch: "main" },
  }));
  assert.deepEqual(jobs, ["readme"]);
  const notice = await until("README job completion", () => replies(49)[0]);
  assert.match(notice, /merged/);
  const pull = [...github.pulls.keys()].at(-1)!;
  const [rejected, approved] = replies(pull);
  assert.match(rejected, /review \(approved\)/);
  assert.match(rejected, /failed — Only README.md was modified/);
  assert.doesNotMatch(rejected, /sign-off/);
  assert.match(approved, /passed — Only README.md was modified/);
  assert.match(approved, /sign-off \(approved\)/);
  assert.equal(github.git(REPO, "diff", "--name-only", base, "main"), "README.md");
});

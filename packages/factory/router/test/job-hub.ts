import assert from "node:assert/strict";
import type { Workflow } from "../../contracts/job.ts";
import type { Agent, ContainerContract, OutpostConfig } from "../../contracts/outpost.ts";
import { replay } from "../../deployer/replay.ts";
import type { RouterStore } from "../handle.ts";
import {
  advanceJob, grantLocks, isDue, jobAttempts, retryDelay, signalJob, startJob,
  type JobAction, type JobResponse, type JobState, type JobWatch,
} from "../jobs.ts";
import type { ContainerBuild } from "../admin.ts";
import type { Run, RunReport, RunResult } from "../run.ts";

export const agent = (id: string) => ({ id, runtime: { id: "claude" } }) as Agent;
export const container = (id: string, ...runtimes: string[]) => ({ id, runtimes: runtimes.map((id) => ({ id })) }) as ContainerContract;
const agents = Object.fromEntries(["builder", "reviewer", "tester", "lead"].map((id) => [id, { runtime: "claude" }]));

/** The report that a run's agent or command makes, or `undefined` while it works. */
export type Work = (run: Run) => Partial<RunReport> & { verdict?: string; summary?: string; notes?: string } | undefined;

export const approve: Work = (run) => {
  const { command, edit } = run.job!;
  if (command) return { command: { code: 0, stdout: '[{"name":"live","status":"passed"}]', stderr: "" } };
  if (edit) return { verdict: "approved", files: [{ path: "README.md", mode: "100644", content: run.id }] };
  return { verdict: "approved" };
};

/**
 * A repo's job queue without its storage, on a fake code host that repeats a write without a second effect, as the real
 * one does. Each checkpoint goes through JSON, so a job can't depend on what an earlier call left in memory.
 */
export class JobHub {
  now = 1_000_000;
  readonly saved: string[] = [];
  readonly watches = new Map<string, JobWatch>();
  readonly runs: Run[] = [];
  readonly actions: JobAction[] = [];
  /** Every commit that the default branch was at. */
  readonly main = ["base-0"];
  readonly heads = new Map<string, { branch: string; base: string; date: string }>();
  readonly comments = new Map<string, { issue: number; text: string }>();
  /** The issues that jobs created in other repos, by their markers. */
  readonly issues = new Map<string, { to: string; text: string }>();
  answer: (action: JobAction) => JobResponse | undefined = () => undefined;
  work: Work = approve;
  result: RunResult = "queued";
  build?: ContainerBuild;
  replayError?: (issue: number) => Error | undefined;
  outpost: OutpostConfig;
  readonly store: RouterStore;
  #workflow: Workflow;

  constructor(workflow: Workflow) {
    this.#workflow = workflow;
    this.outpost = {
      channels: {}, policies: {}, triggers: {}, agents,
      containers: { dev: { runtimes: ["claude"], policies: ["write"], files: {} } },
      jobs: { change: { channel: "issues", event: "issues", match: { labels: ["build"], from: {}, actions: ["opened"] }, container: "dev", secrets: ["TOKEN"], issueRepos: ["acme/docs"] } },
    };
    this.store = {
      config: {
        connections: { "github/gh": { channel: "gh" } },
        codeHost: { provider: "github", connection: "gh", allow: [{ owner: "acme" }], issueRepos: [{ repo: "acme/docs", from: [{ owner: "acme", repo: "api" }] }] },
      },
      channel: () => ({
        token: async (_repo: string, permissions: unknown) => {
          assert.deepEqual(permissions, { contents: "read" });
          return "clone";
        },
        job: async (_repo: string, action: JobAction) => {
          this.actions.push(structuredClone(action));
          return this.answer(action) ?? this.#act(action);
        },
      }),
      rootKey: async () => "root",
      outpost: async () => this.outpost,
      deploys: { build: async () => this.build },
      deployer: {
        replay: async (_program: unknown, input: Parameters<typeof replay>[1]) => {
          const error = this.replayError?.(input.issue.number);
          if (error) throw error;
          return replay(async () => this.#workflow, structuredClone(input));
        },
        run: async (run: Run) => {
          if (this.result === "queued" && !this.runs.some(({ id }) => id === run.id)) this.runs.push(structuredClone(run));
          return this.result;
        },
      },
    } as unknown as RouterStore;
  }

  #act(action: JobAction): JobResponse {
    const base = { branch: "main", sha: this.main.at(-1)! };
    switch (action.kind) {
      case "base": return { kind: "base", base };
      case "checks": return { kind: "checks", pending: [], failed: [] };
      case "notice":
        if (action.update || !this.comments.has(action.marker)) this.comments.set(action.marker, { issue: action.issue, text: action.text });
        return { kind: "notified" };
      case "issue": {
        const { to, marker, text } = action;
        if (!this.issues.has(marker)) this.issues.set(marker, { to, text });
        const number = [...this.issues.keys()].indexOf(marker) + 1;
        return { kind: "created", issue: { number, url: `https://github.com/${to}/issues/${number}` } };
      }
      case "publish": {
        const head = `head-${action.branch}-${action.date}-${action.files[0].content}`;
        const pulls = [...new Set([...this.heads.values()].map(({ branch }) => branch))];
        if (!pulls.includes(action.branch)) pulls.push(action.branch);
        this.heads.set(head, { branch: action.branch, base: action.base.sha, date: action.date });
        return { kind: "published", candidate: { head, pull: 100 + pulls.indexOf(action.branch), base: action.base.sha } };
      }
      case "merge":
        if (this.main.includes(action.candidate.head)) return { kind: "merged" };
        if (action.candidate.base !== base.sha) return { kind: "base", base };
        this.main.push(action.candidate.head);
        return { kind: "merged" };
      // The workflows of this hub have no step that asks for these.
      case "close": return { kind: "notified" };
      case "update": return { kind: "conflict" };
    }
  }

  enqueue(number = this.saved.length + 1) {
    this.saved.push(JSON.stringify(startJob({
      repo: "acme/api", connection: "github/gh", origin: "https://router", name: "change", action: "opened", delivery: String(number),
      issue: { number, title: "Test", body: "" }, agents, secrets: ["TOKEN"], container: { id: "dev", files: {} },
      containers: Object.fromEntries(Object.entries(this.outpost.containers).map(([id, { files, runTimeoutMs, idleTimeoutMs }]) => [id, { files, runTimeoutMs, idleTimeoutMs }])),
    }, this.now)));
    return number;
  }

  job(index = 0): JobState {
    return JSON.parse(this.saved[index]);
  }

  /** Does what an alarm of the queue does. With `crash`, some of the jobs don't get saved after their remote calls. */
  async tick(crash: () => boolean = () => false) {
    const jobs = this.saved.map((_, index) => this.job(index));
    const dispatched = this.runs.length;
    grantLocks(jobs, this.now);
    for (const [index, job] of jobs.entries()) {
      if (job.wake === -1 || !isDue(job, this.watches, this.now)) continue;
      const watches = structuredClone(this.watches);
      let next: number | "done";
      try {
        next = await advanceJob(job, { main: "", modules: {} }, watches, this.store, this.now);
        job.errors = 0;
      } catch {
        next = this.now + retryDelay(++job.errors);
      }
      if (crash()) continue;
      const active = jobAttempts(job);
      for (const { id, since } of active) if (!this.watches.has(id)) this.watches.set(id, { at: since });
      job.wake = next === "done" ? -1 : next;
      this.saved[index] = JSON.stringify(job);
    }
    // Steps of a job start at the same time, so the order that their runs arrive in varies.
    const position = ({ id }: Run) => jobs.flatMap(({ steps }) => steps).findIndex(({ attempt }) => attempt?.id === id);
    this.runs.push(...this.runs.splice(dispatched).sort((a, b) => position(a) - position(b)));
  }

  /** Has the runner of `run` claim it and report. Resolves to whether the queue accepted the report. */
  finish(run: Run, report: ReturnType<Work>) {
    const watch = this.watches.get(run.id);
    if (!watch || !report) return false;
    const { verdict, summary = "ok", notes, ...rest } = report;
    const { base, candidate } = run.job!;
    signalJob(watch, { kind: "claim" }, this.now);
    return signalJob(watch, {
      kind: "finish", text: "",
      report: { commit: candidate?.head ?? base.sha, ...(verdict && { job: { verdict, summary, notes } }), ...rest },
    }, this.now);
  }

  /** Advances the queue, and has each run do `work`, until nothing changes. */
  async settle() {
    for (let idle = 0; idle < 2;) {
      const before = JSON.stringify([this.saved, [...this.watches]]);
      await this.tick();
      for (const run of this.runs) if (!this.watches.get(run.id)?.end) this.finish(run, this.work(run));
      idle = JSON.stringify([this.saved, [...this.watches]]) === before ? idle + 1 : 0;
    }
  }

  names(index = 0) {
    const { issue } = this.job(index);
    return this.runs.filter(({ job }) => job!.issue.number === issue.number).map(({ job }) => job!.name);
  }

  /** The text that the job posted on its issue when it ended. */
  outcome(index = 0) {
    return this.comments.get(this.job(index).branch)?.text;
  }
}

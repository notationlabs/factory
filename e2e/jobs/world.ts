import type { JobAction, JobResponse } from "@notation/factory/router";
import { type JobFile, type Ports, Refusal, type RunRequest, type Signal } from "@notation/factory/jobs";

type Commit = { parents: string[]; files: Record<string, string> };
type Pull = { number: number; branch: string; head: string; base: string; closed?: true };
export type Report = Omit<Extract<Signal, { kind: "finish" }>["report"], "commit"> & { commit?: string };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The file that the fake builder changes for an issue. */
export const fileOf = (issue: number) => `issue-${issue}.ts`;

/** Does what each agent and command is asked, and approves everything. */
export const approve = (run: RunRequest): Report => {
  if (run.command) return { command: { code: 0, stdout: "", stderr: "" } };
  if (run.edit) return { verdict: "approved", summary: "Done.", files: [{ path: fileOf(run.issue.number), mode: "100644", content: run.id }] };
  return { verdict: "approved", summary: "Good." };
};

/** Fakes of GitHub, the containers and the accounts. It has a real history of commits, so merges can conflict. */
export class World {
  readonly commits = new Map<string, Commit>([["base-0", { parents: [], files: { "shared.ts": "0" } }]]);
  /** Every commit that the default branch was at. */
  readonly main = ["base-0"];
  readonly pulls: Pull[] = [];
  readonly actions: JobAction[] = [];
  readonly runs: RunRequest[] = [];
  readonly comments = new Map<string, { issue: number; text: string }>();
  readonly issues: Extract<JobAction, { kind: "issue" }>[] = [];
  readonly limits = new Map<string, number>();
  /** What was under way at each moment, such as "build 3". */
  readonly active = new Set<string>();
  readonly moments: string[][] = [];
  work: (run: RunRequest) => Report | undefined | Promise<Report | undefined> = approve;
  /** The state of a commit's checks. */
  ci: (head: string) => "success" | "failure" | "pending" = () => "success";
  /** How long an agent or a command takes, in ms. */
  duration: (run: RunRequest) => number = () => 5;
  now: () => number = Date.now;
  signal!: (run: string, signal: Signal) => Promise<boolean>;
  #files = new Map<string, JobFile[]>();
  #count = 0;

  readonly ports: Omit<Ports, "jobs"> = {
    act: async (_repo, action) => {
      this.actions.push(structuredClone(action));
      return this.act(action);
    },
    dispatch: async (run) => {
      if (this.runs.some(({ id }) => id === run.id)) return;
      this.runs.push(structuredClone(run));
      void this.#container(run);
    },
    files: {
      save: async (run, files) => { this.#files.set(run, files); },
      load: async (run) => this.#files.get(run)!,
      remove: async (job) => { for (const run of this.#files.keys()) if (run.startsWith(`${job}_`)) this.#files.delete(run); },
    },
    issueRepo: async (_repo, _settings, to) => {
      if (to !== "acme/docs") throw new Refusal(`Add ${to} to the issueRepos.`);
      return to;
    },
    usage: {
      until: async (runtime) => this.limits.get(runtime) ?? 0,
      limit: async (runtime, until) => { this.limits.set(runtime, Math.max(until, this.limits.get(runtime) ?? 0)); },
    },
    now: () => this.now(),
  };

  /** The runs whose files the hub still has. */
  get saved() { return [...this.#files.keys()]; }

  /** Shows that something is under way until the returned function is called. */
  begin(what: string) {
    this.active.add(what);
    this.moments.push([...this.active]);
    return () => { this.active.delete(what); };
  }

  /** The most things of one kind that were under way at once. */
  peak(kind: string) {
    return Math.max(0, ...this.moments.map((moment) => moment.filter((what) => what.startsWith(`${kind} `)).length));
  }

  /** Whether new runs wait for a container. */
  hold = false;

  async #container(run: RunRequest) {
    if (this.hold) return;
    if (!await this.signal(run.id, { kind: "claim" })) return;
    const done = this.begin(`${run.edit ? "build" : run.command ? "live" : "review"} ${run.issue.number}`);
    await sleep(this.duration(run));
    const report = await this.work(run);
    done();
    if (report) await this.signal(run.id, { kind: "finish", report: { commit: run.candidate?.head ?? run.base.sha, ...report } });
  }

  /** Adds a commit to the default branch, as a person would. */
  push(files: Record<string, string>) {
    const tip = this.main.at(-1)!;
    this.main.push(this.commit([tip], { ...this.commits.get(tip)!.files, ...files }));
  }

  commit(parents: string[], files: Record<string, string>) {
    const sha = `c${++this.#count}`;
    this.commits.set(sha, { parents, files });
    return sha;
  }

  /** Merges two commits that both started from `base`, or returns `undefined` if they changed the same file. */
  mergeTrees(ours: string, theirs: string, base: string) {
    const [a, b, o] = [ours, theirs, base].map((sha) => this.commits.get(sha)!.files);
    const merged = { ...a };
    for (const [path, content] of Object.entries(b)) {
      if (content === o[path]) continue;
      if (a[path] !== o[path] && a[path] !== content) return undefined;
      merged[path] = content;
    }
    return merged;
  }

  act(action: JobAction): JobResponse | Promise<JobResponse> {
    const tip = this.main.at(-1)!;
    const pullOf = (number: number) => this.pulls.find((pull) => pull.number === number)!;
    switch (action.kind) {
      case "base": return { kind: "base", base: { branch: "main", sha: tip } };
      case "notice":
        if (action.update || !this.comments.has(action.marker)) this.comments.set(action.marker, { issue: action.issue, text: action.text });
        return { kind: "notified" };
      case "checks": {
        const state = this.ci(action.head);
        const { head, base } = pullOf(action.pull!);
        if (state === "pending") {
          const conflict = !this.mergeTrees(head, tip, base);
          return { kind: "checks", pending: action.names, failed: [], ...(conflict && { conflict }) };
        }
        return { kind: "checks", pending: [], failed: state === "failure" ? action.names : [] };
      }
      case "publish": {
        const { previous, base, branch } = action;
        const files = { ...this.commits.get(base.sha)!.files, ...Object.fromEntries(action.files.map(({ path, content }) => [path, content!])) };
        const head = this.commit(previous ? [previous.head, base.sha] : [base.sha], files);
        let pull = previous && pullOf(previous.pull);
        if (pull) Object.assign(pull, { head, base: base.sha });
        else this.pulls.push(pull = { number: 100 + this.pulls.length, branch, head, base: base.sha });
        return { kind: "published", candidate: { head, pull: pull.number, base: base.sha } };
      }
      case "update": {
        const pull = pullOf(action.candidate.pull);
        if (pull.head !== action.candidate.head) return { kind: "blocked", reason: "The job branch was changed outside Factory." };
        const files = this.mergeTrees(pull.head, action.base.sha, pull.base);
        if (!files) return { kind: "conflict" };
        Object.assign(pull, { head: this.commit([pull.head, action.base.sha], files), base: action.base.sha });
        return { kind: "published", candidate: { head: pull.head, pull: pull.number, base: pull.base } };
      }
      case "merge": {
        const { head, base } = action.candidate;
        if (this.main.includes(head)) return { kind: "merged" };
        if (base !== tip) return { kind: "base", base: { branch: "main", sha: tip } };
        this.main.push(head);
        return { kind: "merged" };
      }
      case "close": {
        const pull = pullOf(action.candidate.pull);
        if (pull.head !== action.candidate.head || this.main.includes(pull.head)) return { kind: "notified" };
        pull.closed = true;
        return { kind: "closed" };
      }
      case "issue": {
        if (!this.issues.some(({ marker }) => marker === action.marker)) this.issues.push(action);
        const number = this.issues.findIndex(({ marker }) => marker === action.marker) + 1;
        return { kind: "created", issue: { number, url: `https://github.com/${action.to}/issues/${number}` } };
      }
      default: throw new Error(`The fake has no ${(action as JobAction).kind}.`);
    }
  }
}

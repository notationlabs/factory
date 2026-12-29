import type { JobsRequest, JobsResult, PausedJob } from "@notation/factory/router";
import { parseFlags } from "./args.ts";
import { hubFor, outpost } from "./container.ts";
import { operatorHub } from "./hub.ts";
import { admin } from "./operator.ts";
import { mark, out, plain, type Style } from "./style.ts";

export type JobsArgs = { repo?: string; issue?: number; hub?: string };

/** The arguments of `factory jobs pause` and `factory jobs resume`. */
export const parseJobsArgs = (args: string[]): JobsArgs => {
  const { repo, issue, hub } = parseFlags(args, { values: ["repo", "issue", "hub"] }).values;
  if (issue !== undefined && !/^[1-9]\d*$/.test(issue)) throw new Error(`--issue takes an issue's number, not ${issue}.`);
  return { ...(repo && { repo }), ...(hub && { hub }), ...(issue && { issue: Number(issue) }) };
};

/** What the command prints about the jobs that it paused or resumed. */
export const describeJobs = (action: "pause" | "resume", repo: string, issue: number | undefined, jobs: PausedJob[], style: Style = plain): string[] => {
  const target = style("bold", issue === undefined ? repo : `${repo}#${issue}`);
  const done = mark(style, "done");
  const lines = [action === "pause"
    ? `${done}Paused the jobs of ${target}. Jobs that are queued later wait too.`
    : `${done}Resumed the jobs of ${target}.`];
  for (const job of jobs) {
    const notes = action === "pause"
      ? [
          ...(job.running.length ? [`${job.running.join(", ")} will finish first`] : []),
          ...(job.locks.length ? [`it keeps the lock ${job.locks.join(", ")}, which other jobs can be waiting for`] : []),
        ]
      : job.paused ? [issue === undefined ? "still paused, since its issue is paused" : "still paused, since its repository is paused"] : [];
    lines.push(`  ${style("bold", `#${job.issue} ${job.name}`)}${notes.length ? `: ${style("yellow", notes.join("; "))}` : ""}`);
  }
  if (!jobs.length) lines.push(`  ${style("dim", "No jobs are queued or running there now.")}`);
  return lines;
};

/** Pauses or resumes the jobs of an issue, or of the whole repo. */
export const switchJobs = async (action: "pause" | "resume", { repo: given, issue, hub: flag }: JobsArgs) => {
  const { repo, config } = await outpost(given);
  // A named hub decides for itself. It can still resume the jobs of a repo whose outpost was removed.
  const named = flag ?? config.hub;
  const hub = named ? operatorHub({ flag: named, known: [] }) : (await hubFor(repo, undefined, config)).hub;
  const body: JobsRequest = { repo, ...(issue !== undefined && { issue }) };
  const { jobs } = await admin<JobsResult>(hub, "POST", `/admin/jobs/${action}`, body);
  for (const line of describeJobs(action, repo, issue, jobs, out)) console.log(line);
};

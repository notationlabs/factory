import type { AgentEntry } from "../contracts/outpost.ts";
import type { RunReport } from "./run.ts";
import { parseInstanceName, type SessionRecord } from "./sessions.ts";

/** What the router knows about a run when it adds the footer to the run's last reply. */
export type FooterFacts = {
  session: SessionRecord;
  /** The agent's entry in the outpost config, for its model and effort. */
  agent?: AgentEntry;
  /** How the run's trigger mentions the agent, such as `@factory`. */
  mention?: string;
  report?: RunReport;
  /** The session's URL, when a role grants `sessions:resume` on the repo. */
  resume?: string;
  /**
   * Set when a role grants `containers:ssh` on the repo. `container` says
   * whether the command needs `--container`, because the outpost has more
   * than one container.
   */
  ssh?: { container: boolean };
};

// The runner writes the report, so its text can't close a code span, a table cell or the HTML around it.
const clean = (text: string) =>
  text
    .replace(/[`|<>]/g, "")
    .replace(/\s+/g, " ")
    .trim();

const code = (text: string) => `\`${clean(text)}\``;

const tokens = (n: number) => {
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
};

const duration = (ms: number) => {
  const seconds = Math.round(ms / 1000);
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  if (h) return `${h}h ${m}m`;
  return m ? `${m}m ${s}s` : `${s}s`;
};

const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;

const text = (value: unknown) => (typeof value === "string" ? clean(value) || undefined : undefined);

// Text outside a code span, from the runner's report, can't mention anyone or make a link.
const plain = (value: unknown) => text(typeof value === "string" ? value.replace(/[@[\]]/g, "") : value);

// A value in a command, quoted for a shell unless it needs no quotes.
const arg = (value: string) => (/^[\w./:@-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`);

const capitalized = (value: string | undefined) => value && value.charAt(0).toUpperCase() + value.slice(1);

/**
 * The footer that the router adds to the end of a run's last reply: a
 * collapsed `•••` that expands to a table. It leaves out each row that the
 * router and the run's report don't know.
 */
export const replyFooter = ({ session, agent, mention, report = {}, resume, ssh }: FooterFacts) => {
  const stats = report.stats ?? {};
  const place = parseInstanceName(session.instance);
  const branch = place && "branch" in place ? place.branch : undefined;
  const used = positive(stats.contextUsed) ? stats.contextUsed : undefined;
  const window = positive(stats.contextWindow) ? stats.contextWindow : undefined;
  const left = used !== undefined && window ? Math.max(0, Math.min(100, Math.round(100 * (1 - used / window)))) : undefined;
  const runtime = plain(report.runtime);
  const version = plain(stats.version);
  const commit = plain(report.commit);
  const run = [
    positive(report.ms) && duration(report.ms),
    positive(stats.turns) && `${stats.turns} ${stats.turns === 1 ? "turn" : "turns"}`,
    positive(stats.costUsd) && `$${stats.costUsd.toFixed(2)}`,
  ].filter(Boolean);
  const target = branch !== undefined ? `--branch ${arg(branch)}` : `--conversation ${arg(session.conversation)}`;
  const sshCommand = ssh && `factory container ssh --repo ${arg(session.repo)}${ssh.container ? ` --container ${arg(session.container)}` : ""} ${target}`;

  const rows: [string, string | undefined][] = [
    ["Harness", runtime && `${runtime}${version ? ` ${version}` : ""}`],
    ["Model", plain(report.model) ?? plain(agent?.model)],
    ["Effort", capitalized(plain(report.effort) ?? plain(agent?.effort))],
    ["Worktree", branch !== undefined ? plain(branch) : "scratch"],
    ["Commit", commit?.slice(0, 7)],
    [
      "Context",
      used !== undefined ? (window ? `${tokens(used)} of ${tokens(window)} tokens used, ${left}% left` : `${tokens(used)} tokens used`) : undefined,
    ],
    ["Run", run.length ? run.join(", ") : undefined],
    ["Container", plain(session.container)],
    ["Instance", plain(session.instance)],
    ["Session ID", plain(session.id)],
    ["Resume", resume && code(`factory container resume ${resume}`)],
    ["SSH", sshCommand && code(sshCommand)],
  ];
  return [
    "<details>",
    "<summary>•••</summary>",
    "<br />",
    "",
    `| Agent | ${code(mention ?? session.agent)} |`,
    "| --- | --- |",
    ...rows.flatMap(([label, value]) => (value ? [`| ${label} | ${value} |`] : [])),
    "",
    "</details>",
  ].join("\n");
};

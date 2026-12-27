import * as v from "valibot";

/** Who may start a run, or who a role is for. Data, so the router can check it when a delivery or a request arrives. */
const authorSet = v.union([
  v.object({ kind: v.literal("collaborators") }),
  v.object({
    kind: v.literal("team"),
    slug: v.pipe(v.string(), v.regex(/^[^/\s]+\/[^/\s]+$/, "A team is named as org/team-slug, such as acme/core.")),
  }),
  v.object({ kind: v.literal("user"), login: v.string() }),
  v.object({ kind: v.literal("user"), id: v.pipe(v.number(), v.integer()) }),
]);
export type AuthorSet = v.InferOutput<typeof authorSet>;

/** People with write access to the repo. */
export const collaborators = (): AuthorSet => ({ kind: "collaborators" });
/**
 * Active members of a team, named as `org/team-slug`, such as `"acme/core"`.
 * The App must be installed in the org, with the organization permission
 * Members read.
 */
export const team = (slug: string): AuthorSet => ({ kind: "team", slug });
/** One user, by login or by numeric account id. An id keeps matching after the user renames their account. */
export const user = (user: string | number): AuthorSet =>
  typeof user === "number" ? { kind: "user", id: user } : { kind: "user", login: user };

/** One author set, or a list. Nothing is trusted by default. */
export const authorSets = v.union([authorSet, v.array(authorSet)]);

/**
 * With `mention`: the label that a run started by a mention adds to the
 * issue. While the issue has the label, a new comment matches without the
 * mention. Defaults to `<mention without @>:listening`. `false` adds no label.
 * GitHub limits label names to 50 characters.
 */
const listen = v.optional(v.union([v.pipe(v.string(), v.minLength(1), v.maxLength(50)), v.literal(false)]));

export const issueSelector = v.object({
  actions: v.optional(
    v.array(v.picklist(["opened", "edited", "reopened", "labeled", "unlabeled"])),
    ["opened"],
  ),
  mention: v.optional(v.string()),
  listen,
  labels: v.optional(v.array(v.string())),
  from: authorSets,
});
export type IssueSelector = v.InferInput<typeof issueSelector>;

export const issueCommentSelector = v.object({
  actions: v.optional(v.array(v.picklist(["created", "edited"])), ["created"]),
  mention: v.optional(v.string()),
  listen,
  labels: v.optional(v.array(v.string())),
  from: authorSets,
});
export type IssueCommentSelector = v.InferInput<typeof issueCommentSelector>;

/** The parts of GitHub's webhook payloads worktree functions read. */
type User = { login: string };
type Issue = {
  number: number;
  title: string;
  body: string | null;
  labels: { name: string }[];
  user: User;
  /** Set when the issue is a pull request. */
  pull_request?: { url: string };
};
type Repository = { full_name: string; default_branch: string };

export type IssueEvent = {
  action: "opened" | "edited" | "reopened" | "labeled" | "unlabeled";
  issue: Issue;
  /** The label that was added or removed, for a `labeled` or `unlabeled` event. */
  label?: { name: string };
  repository: Repository;
  sender: User;
};

export type IssueCommentEvent = {
  action: "created" | "edited";
  issue: Issue;
  comment: { id: number; body: string; user: User };
  repository: Repository;
  sender: User;
};

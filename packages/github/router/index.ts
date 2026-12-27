import { jobAction } from "./jobs.ts";
import {
  type AuthorCheck,
  type Channel,
  type ChannelContext,
  type Conversation,
  type Delivery,
  deriveKey,
  hmacHex,
  type Operator,
  type Received,
  type RoleMatch,
  type ThreadMessage,
  timingSafeEqual,
} from "@notation/factory/router";
import type { AuthorSet } from "../implementations/selectors.ts";
import { appJwt } from "./app-jwt.ts";
import { repoRole, teamMember } from "./membership.ts";
import { signIn, signInUrl } from "./operators.ts";
import {
  type AppAuth,
  addLabels,
  comment,
  deleteComment,
  installedRepos,
  type IssueComment,
  installationRepos,
  issueComments,
  issuePost,
  labelledBy,
  PUSH_ROLES,
  reactEyes,
  readDir,
  removeLabel,
  repoToken,
  sharedRepoToken,
  sourceChanges,
  tokenProblem,
  unreactEyes,
  writeCheck as writeRepoCheck,
  writeStatus as writeRepoStatus,
} from "./repos.ts";

/** The webhook secret of the App with id `appId`, which the router derives from the root key. */
export const webhookSecret = (rootKey: string, appId: string) =>
  deriveKey(rootKey, `github:webhook:${appId}`);

/** Checks GitHub's `X-Hub-Signature-256` header against the raw request body. */
export const verifySignature = async (
  secret: string,
  body: Uint8Array<ArrayBuffer>,
  header: string | null,
) => {
  if (!header?.startsWith("sha256=")) return false;
  return timingSafeEqual(header.slice(7), await hmacHex(secret, body));
};

/** The names of what a GitHub channel reads from its context. */
export const CHANNEL_SECRETS = { rootKey: "ROOT_KEY", privateKey: "PRIVATE_KEY", clientSecret: "CLIENT_SECRET" } as const;
export const CHANNEL_VALUES = { appId: "APP_ID", clientId: "CLIENT_ID" } as const;

/**
 * Someone who posted to a thread. `id` is their numeric account id, if the
 * payload has it. `bot` is set for an App or another bot account. `role` is
 * their role on the repo, if GitHub said, and `write` is whether that role
 * can push.
 */
export type Author = { login: string; id?: number; bot: boolean; role?: string; write: boolean };

/** The parts of an issue or comment event that selectors read. */
export type GithubEvent = {
  action: string;
  /** The author of the comment, or of the issue. */
  author: Author;
  /**
   * Who acted, for an issue event that posted no message, such as adding a
   * label. The issue's author must match too, since the prompt quotes the
   * opening post.
   */
  actor?: Author;
  body: string;
  /** The body before an edit. The same as `body` when an edit didn't change it. */
  before: string;
  labels: string[];
  /** The label that the event added or removed. */
  label?: string;
  /** Whether the event is the opening of the issue, or a label that was added so soon after it that the event of an earlier label can still be on its way. */
  opening?: boolean;
};

/** The data of an event that no selector reads. */
const NO_POST: GithubEvent = { action: "", author: { login: "", bot: false, write: false }, body: "", before: "", labels: [] };

type Post = {
  body?: string | null;
  user?: { login: string; id?: number; type?: string };
};

const authorOf = (post: Post): Author => ({
  login: post.user?.login ?? "",
  ...(typeof post.user?.id === "number" && { id: post.user.id }),
  bot: post.user?.type === "Bot",
  write: false,
});

/**
 * Whether the labels that the issue has can be news. GitHub sends an event for the new issue and one for each label that
 * it was opened with, in any order. It dates those labels up to about three seconds after the issue.
 */
const isOpening = ({ action, issue }: any) =>
  action === "opened" || (action === "labeled" && Date.parse(issue?.updated_at) - Date.parse(issue?.created_at) <= 10_000);

/** Whether an issue or comment event with `action` posted a message. Other events, such as adding a label, start a run with what happened. */
const postsMessage = (action: string) => action === "opened" || action === "created" || action === "edited";

const parse = (event: string, payload: any): GithubEvent | undefined => {
  const post: Post | undefined =
    event === "issue_comment"
      ? payload.comment
      : event === "issues"
        ? payload.issue
        : undefined;
  if (!post || typeof payload.action !== "string") return undefined;
  const body = post.body ?? "";
  return {
    action: payload.action,
    author: authorOf(post),
    ...(!postsMessage(payload.action) && payload.sender && { actor: authorOf({ user: payload.sender }) }),
    body,
    before: payload.changes?.body?.from ?? body,
    labels: (payload.issue?.labels ?? []).map((l: { name: string }) => l.name),
    ...(payload.label?.name && { label: payload.label.name }),
    ...(event === "issues" && isOpening(payload) && { opening: true }),
  };
};

/** The id of the conversation on an issue or pull request of `repo`. */
const conversationId = (repo: string, number: number) => `github:${repo}#${number}`.toLowerCase();

/** The conversation that the event ended: its issue or pull request closed, or its issue was deleted or moved to another repo. */
const endedBy = (event: string, payload: any): string | undefined => {
  const repo: string | undefined = payload.repository?.full_name;
  const post =
    event === "issues" && ["closed", "deleted", "transferred"].includes(payload.action)
      ? payload.issue
      : event === "pull_request" && payload.action === "closed"
        ? payload.pull_request
        : undefined;
  return repo && post ? conversationId(repo, post.number) : undefined;
};

/** The parts of an issue or comment payload that worktree functions and prompts read. */
const eventPayload = (payload: any) => ({
  action: payload.action,
  issue: payload.issue && {
    number: payload.issue.number,
    title: payload.issue.title,
    body: payload.issue.body,
    labels: (payload.issue.labels ?? []).map((l: { name: string }) => ({ name: l.name })),
    user: { login: payload.issue.user?.login, type: payload.issue.user?.type },
    ...(payload.issue.pull_request && { pull_request: { url: payload.issue.pull_request.url } }),
  },
  ...(payload.comment && {
    comment: { id: payload.comment.id, body: payload.comment.body, user: { login: payload.comment.user?.login } },
  }),
  ...(payload.label && { label: { name: payload.label.name } }),
  repository: { full_name: payload.repository?.full_name, default_branch: payload.repository?.default_branch },
  sender: { login: payload.sender?.login },
});

type Payload = ReturnType<typeof eventPayload>;

/**
 * Where a run's replies go: an issue or a pull request, and the agent whose
 * replies they are. `from` is the run's trigger's, which decides who in the
 * thread can trigger the agent.
 */
export type Thread = { repo: string; issue: number; agent?: string; from?: AuthorSet | AuthorSet[] };

/** The hidden marker at the start of an agent's reply, which names the agent. */
const agentMarker = (agent: string) => `<!-- factory:agent=${agent} -->`;
const AGENT_MARKER = /^<!-- factory:agent=([\w.-]+) -->\n?/;

/** The post's author and body, and the agent that posted it. Only this App's posts can name an agent. */
const readPost = (post: Omit<IssueComment, "id">, appId: string) => {
  const body = post.body ?? "";
  const marker = String(post.performed_via_github_app?.id ?? "") === appId ? body.match(AGENT_MARKER) : null;
  return {
    author: authorOf(post),
    body: marker ? body.slice(marker[0].length) : body,
    agent: marker?.[1],
  };
};

/** The id of an issue's opening post among its thread's messages. Comments' ids are numbers. */
const OPENING_POST = "issue";

/** What happened to the issue, and who did it, for an event that posted no message, such as a label being added. */
const eventOf = (payload: Payload, kind: string) => {
  const { action } = payload;
  if (postsMessage(action)) return undefined;
  const by = payload.sender.login ? ` by @${payload.sender.login}` : "";
  if (action === "labeled") {
    const label = payload.label?.name ? ` \`${payload.label.name}\`` : "";
    return `The ${kind} was labelled${label}${by}.`;
  }
  if (action === "unlabeled") return `The label \`${payload.label?.name}\` was removed from the ${kind}${by}.`;
  return `The ${kind} was ${action}${by}.`;
};

/**
 * The messages in an issue's thread: its opening post, then its comments.
 * Each person's role comes from GitHub, and whether they can trigger the
 * agent from `from`.
 */
const threadMessages = async (auth: AppAuth, { repo, issue, from = [] }: Thread): Promise<ThreadMessage[]> => {
  const [opening, comments] = await Promise.all([issuePost(auth, repo, issue), issueComments(auth, repo, { issue })]);
  const posts = [
    { id: OPENING_POST, ...readPost(opening, auth.appId) },
    ...comments.map((c) => ({ id: String(c.id), ...readPost(c, auth.appId) })),
  ];
  await resolveRoles(metadataToken(auth, repo), repo, posts.map((p) => p.author));
  const teams = teamCheck(async () => auth);
  return Promise.all(
    posts.map(async ({ id, author, body, agent }) => {
      const message: ThreadMessage = { id, author: `@${author.login}`, body };
      if (agent) message.agent = agent;
      else if (author.bot) message.bot = true;
      else {
        if (author.role) message.role = author.role;
        message.canTrigger = (await checkAuthor(from, author, teams)).result === "allowed";
      }
      return message;
    }),
  );
};

const context = (repo: string, kind: string, issue: Payload["issue"]) =>
  `The ${kind} is ${repo}#${issue.number}: ${issue.title}. The gh CLI is signed in for ${repo}.

A message's role is its author's role on the repo. admin, maintain and write can push. triage can manage issues and pull requests, but can't push. read can only read. none has no access. A message with agent is a reply from that agent on this hub. A message from any other bot has neither, and bots can't trigger agents.`;

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Whether `body` mentions `mention` as GitHub would: case-insensitively, and
 * not as part of a longer name or an email address (`@claudette`,
 * `me@claude.ai`).
 */
export const mentions = (body: string, mention: string) =>
  new RegExp(`(?<![\\w@.-])${escapeRegExp(mention)}(?![\\w-])`, "i").test(body);

/** What a comment asks for if it starts with the command `/new` or `/compact [focus]`, on its own or after `mention`. */
const commandOf = (body: string, mention?: string): Pick<Conversation, "newSession" | "compact"> => {
  const own = mention ? `(?:${escapeRegExp(mention)}(?![\\w-])[\\s,:]*)?` : "";
  const [, name, rest = ""] = new RegExp(`^\\s*${own}/(new|compact)(?!\\S)([^]*)$`, "i").exec(body) ?? [];
  if (!name) return {};
  if (name.toLowerCase() === "new") return { newSession: true };
  const focus = rest.trim();
  return { compact: focus ? { focus } : {} };
};

type Selector = {
  actions: string[];
  mention?: string;
  listen?: string | false;
  labels?: string[];
  from: AuthorSet | AuthorSet[];
};

const LISTENING = ":listening";

/** The label that keeps a mention selector listening, if it has one. Outposts deployed before `listen` existed get the default too. */
const listenLabel = (selector: Pick<Selector, "mention" | "listen">) => {
  if (!selector.mention || selector.listen === false) return undefined;
  // GitHub limits label names to 50 characters, which a team's mention can pass.
  return selector.listen ?? `${selector.mention.replace(/^@/, "").slice(0, 50 - LISTENING.length)}${LISTENING}`;
};

const hasLabel = (labels: string[], label: string) => labels.some((l) => l.toLowerCase() === label.toLowerCase());

const HANDLE = /(?<![\w@.-])@[\w-]+(?:\/[\w-]+)?/g;

/** Code and quoted lines, where an `@` isn't a mention. */
const NOT_MENTIONS = /```[\s\S]*?(?:```|(?![\s\S]))|`[^`\n]*`|^>.*$/gm;

/** The lowercased handles that `body` mentions, without the `@`, outside code and quotes. */
const handles = (body: string) => (body.replace(NOT_MENTIONS, "").match(HANDLE) ?? []).map((h) => h.slice(1).toLowerCase());

const handleOf = (mention: string) => mention.replace(/^@/, "").toLowerCase();

/** Whether the event's body mentions another agent in the repo's outpost than the one that `mention` names. */
const mentionsOtherAgent = (event: GithubEvent, mention: string, selectors: Selector[]) => {
  const own = handleOf(mention);
  const agents = new Set(selectors.flatMap((s) => (s.mention ? [handleOf(s.mention)] : [])));
  return handles(event.body).some((h) => h !== own && agents.has(h));
};

/** Whether the event's body mentions `mention`. An edit counts only if it newly adds the mention. */
const newlyMentions = (event: GithubEvent, mention: string) =>
  mentions(event.body, mention) && !(event.action === "edited" && mentions(event.before, mention));

const selects = (selector: Selector, event: GithubEvent, selectors: Selector[]) => {
  if (!selector.actions.includes(event.action)) return false;
  // GitHub leaves the removed label out of the issue's labels.
  const removed = event.action === "unlabeled" && event.label ? [event.label] : [];
  if (removed.length && selector.labels?.length && !hasLabel(selector.labels, removed[0]!)) return false;
  if (selector.labels?.some((l) => !hasLabel([...event.labels, ...removed], l))) return false;
  if (selector.mention && !newlyMentions(event, selector.mention)) {
    // On an issue with the listen label, a new comment matches without the mention, unless it mentions another agent. Edits don't.
    const label = listenLabel(selector);
    const listening =
      event.action === "created" && label !== undefined && hasLabel(event.labels, label) && !mentionsOtherAgent(event, selector.mention, selectors);
    if (!listening) return false;
  }
  return true;
};

/** Whether the event tells a job to pause or resume. A comment has to mention the selector's `mention` each time. */
const commands = (selector: Selector, event: GithubEvent) => {
  const { labels } = selector;
  // Another label on an issue that has the selector's labels isn't a new command.
  if (event.action === "labeled" && labels?.length && !hasLabel(labels, event.label ?? "")) return false;
  return selects({ ...selector, listen: false }, event, []);
};

/**
 * Whether a new issue has the labels that pause its job, although the event is about something else. Without this, the
 * job can start before the event of its pause label arrives.
 */
const opensPaused = ({ actions, labels, mention }: Selector, event: GithubEvent) =>
  Boolean(event.opening && actions.includes("labeled") && labels?.length && !mention && labels.every((l) => hasLabel(event.labels, l)));

/** Whether a user author set names the person, by account id or by login. Logins match without case. */
const isUser = (set: AuthorSet, person: { login: string; id?: number }) =>
  set.kind === "user" &&
  ("id" in set ? set.id === person.id : set.login.toLowerCase() === person.login.toLowerCase());

const setsOf = (from: AuthorSet | AuthorSet[]) => (Array.isArray(from) ? from : [from]);

/** Whether `login` is an active member of a team, as `org/team-slug`. */
type TeamCheck = (team: string, login: string) => Promise<boolean>;

/** A team check that logs a failure and counts it as not a member. */
const teamCheck = (auth: () => Promise<AppAuth>): TeamCheck => async (team, login) => {
  try {
    return await teamMember(auth, team, login);
  } catch (error) {
    console.log(JSON.stringify({ state: "team check failed", team, login, error: error instanceof Error ? error.message : String(error) }));
    return false;
  }
};

/** Whether `author` may start a run. Bots never match. A team is asked about only if nothing else matches. */
const checkAuthor = async (from: Selector["from"], author: Author, teams: TeamCheck): Promise<AuthorCheck> => {
  if (author.bot) return { result: "denied" };
  const sets = setsOf(from);
  if (sets.some((s) => isUser(s, author) || (s.kind === "collaborators" && author.write))) return { result: "allowed" };
  for (const s of sets) {
    if (s.kind === "team" && author.login && (await teams(s.slug, author.login))) return { result: "allowed" };
  }
  return { result: "denied" };
};

/** Whether the event's author, and its actor if it has one, may start a run. Both must be allowed. */
const checkEvent = async (from: Selector["from"], event: GithubEvent, teams: TeamCheck): Promise<AuthorCheck> => {
  const checks = await Promise.all([event.author, ...(event.actor ? [event.actor] : [])].map((a) => checkAuthor(from, a, teams)));
  return checks.every((c) => c.result === "allowed") ? { result: "allowed" } : { result: "denied" };
};

/** A token for reading `repo`'s metadata, asked for the first time it's called and shared after that. */
const metadataToken = (auth: AppAuth, repo: string) => {
  let token: Promise<string> | undefined;
  return () => (token ??= sharedRepoToken(auth, repo, { metadata: "read" }));
};

/**
 * Sets `role` and `write` on the people among `authors`, by asking GitHub,
 * or from GitHub's answer of up to a minute ago. If GitHub can't answer,
 * they stay without a role.
 */
const resolveRoles = async (token: () => Promise<string>, repo: string, authors: Author[]) => {
  const people = authors.filter((a) => !a.bot && a.login && a.role === undefined);
  if (people.length === 0) return;
  try {
    const logins = [...new Set(people.map((a) => a.login))];
    const found = new Map(await Promise.all(logins.map(async (login) => [login, await repoRole(token, repo, login)] as const)));
    for (const a of people) {
      a.role = found.get(a.login);
      a.write = PUSH_ROLES.has(a.role ?? "");
    }
  } catch (error) {
    console.log(JSON.stringify({ state: "role check failed", repo, error: error instanceof Error ? error.message : String(error) }));
  }
};

/**
 * Whom a role's `who` matches: a listed user, or an active member of a
 * listed team, on every repo, and with `collaborators()`, the repos among
 * `repos` where the person can push. It throws GitHub's error only if a
 * check failed and nothing matched.
 */
const matchRole = async (auth: () => Promise<AppAuth>, who: AuthorSet | AuthorSet[], person: Operator, repos: string[]): Promise<RoleMatch> => {
  const sets = setsOf(who);
  if (sets.some((s) => isUser(s, { login: person.login, id: Number(person.id) }))) return { all: true, repos: [] };
  const errors: unknown[] = [];
  for (const s of sets) {
    if (s.kind !== "team") continue;
    try {
      if (await teamMember(auth, s.slug, person.login)) return { all: true, repos: [] };
    } catch (error) {
      errors.push(error);
    }
  }
  const matched: string[] = [];
  if (sets.some((s) => s.kind === "collaborators")) {
    await Promise.all(
      repos.map(async (repo) => {
        try {
          const token = async () => sharedRepoToken(await auth(), repo, { metadata: "read" });
          if (PUSH_ROLES.has(await repoRole(token, repo, person.login))) matched.push(repo);
        } catch (error) {
          errors.push(error);
        }
      }),
    );
  }
  if (!matched.length && errors.length) throw errors[0];
  return { all: false, repos: matched };
};

/** One GitHub App's webhook. A delivery's scope is its repo. */
export const channel = (ctx: ChannelContext): Channel<GithubEvent> => {
  const appId = ctx.value(CHANNEL_VALUES.appId);
  const rootKey = () => ctx.secret(CHANNEL_SECRETS.rootKey);
  const auth = async () => ({ appId, privateKey: await ctx.secret(CHANNEL_SECRETS.privateKey) });
  return {
    async job(repo, action) {
      return jobAction(await auth(), repo, action);
    },

    async receive(request) {
      const target = request.headers.get("x-github-hook-installation-target-id");
      if (target !== appId) {
        return { status: "rejected", reason: `delivery for App ${target}, not ${appId}` };
      }

      const body = new Uint8Array(await request.arrayBuffer());
      const secret = await webhookSecret(await rootKey(), appId);
      const signature = request.headers.get("x-hub-signature-256");
      if (!(await verifySignature(secret, body, signature))) {
        return { status: "rejected", reason: "bad signature" };
      }

      const event = request.headers.get("x-github-event") ?? "";
      const payload = JSON.parse(new TextDecoder().decode(body));
      // GitHub leaves the installation's repos out of this event.
      if (event === "installation" && payload.action === "new_permissions_accepted" && !payload.repositories) {
        payload.repositories = (await installationRepos(await auth(), payload.installation.id)).map((full_name) => ({ full_name }));
      }
      const changes = sourceChanges(event, payload);
      if (changes?.length) return { status: "source", changes };
      const repo: string | undefined = payload.repository?.full_name;
      const id = request.headers.get("x-github-delivery") ?? "";
      const ended = endedBy(event, payload);
      // Its event name matches no trigger, so it only tells the hub's services.
      const onlyEnded = (reason: string): Received<GithubEvent> =>
        repo && ended
          ? {
              status: "accepted",
              delivery: { id, scope: repo, repo, event: "conversation_ended", data: NO_POST, payload: {}, ended },
            }
          : { status: "ignored", reason };
      const data = parse(event, payload);
      if (!repo || !data) return onlyEnded(event);
      // The App's own replies would otherwise start runs.
      const post = event === "issue_comment" ? payload.comment : payload.issue;
      if (String(post?.performed_via_github_app?.id ?? "") === appId) return onlyEnded("posted by this App");
      const happened = Date.parse((payload.comment ?? payload.issue)?.updated_at);
      await resolveRoles(metadataToken(await auth(), repo), repo, [data.author, ...(data.actor ? [data.actor] : [])]);
      return {
        status: "accepted",
        delivery: {
          id,
          scope: repo,
          repo,
          event,
          data,
          payload: eventPayload(payload),
          ...(happened && { at: happened }),
          ...(typeof post?.html_url === "string" && { url: post.html_url }),
          ...(ended && { ended }),
        },
      };
    },

    async match(selector, delivery, selectors, command) {
      const s = selector as Selector;
      if (command) {
        const { data } = delivery;
        const teams = teamCheck(auth);
        if (!commands(s, data)) {
          if (command !== "pause" || !opensPaused(s, data)) return undefined;
          // The person who opens an issue gives it the labels that it opens with. Anyone can have added a later one.
          if (data.action === "opened") return checkAuthor(s.from, data.author, teams);
          const app = await auth();
          const { user, at } = await labelledBy(app, delivery.repo, (delivery.payload as Payload).issue!.number, s.labels!, {
            label: data.label!, login: data.actor!.login, at: delivery.at!,
          });
          const person = authorOf({ user });
          await resolveRoles(metadataToken(app, delivery.repo), delivery.repo, [person]);
          return { ...(await checkAuthor(s.from, person, teams)), at };
        }
        // Someone else can edit a post, and the event has only the role of its author.
        const { sender } = delivery.payload as Payload;
        if (data.action === "edited" && sender.login !== data.author.login) return { result: "denied" };
        return checkAuthor(s.from, data.actor ?? data.author, teams);
      }
      return selects(s, delivery.data, selectors as Selector[])
        ? checkEvent(s.from, delivery.data, teamCheck(auth))
        : undefined;
    },

    async sync(url) {
      await setWebhookConfig({
        appId,
        privateKey: await ctx.secret(CHANNEL_SECRETS.privateKey),
        rootKey: await rootKey(),
        url,
      });
    },

    async read(repo, dir, ref) {
      return readDir(await auth(), repo, dir, ref);
    },

    async writeStatus(repo, status) {
      await writeRepoStatus(await auth(), repo, status);
    },

    async writeCheck(repo, ref, check) {
      await writeRepoCheck(await auth(), repo, ref, check);
    },

    async checkToken(repo, permissions) {
      return tokenProblem(await auth(), repo, permissions);
    },

    conversation(delivery, { selector, agent }) {
      const payload = delivery.payload as Payload;
      const { issue } = payload;
      const kind = issue.pull_request ? "pull request" : "issue";
      const { from, mention } = selector as Selector;
      const thread: Thread = { repo: delivery.repo, issue: issue.number, agent, from };
      const event = eventOf(payload, kind);
      return {
        id: conversationId(thread.repo, thread.issue),
        ...(event ? { event } : { message: payload.comment ? String(payload.comment.id) : OPENING_POST }),
        ...(payload.comment && commandOf(delivery.data.body, mention)),
        thread,
        channel: `GitHub ${kind}`,
        context: context(delivery.repo, kind, issue),
      };
    },

    async messages(thread) {
      return threadMessages(await auth(), thread as Thread);
    },

    async acknowledge(delivery, selectors, all) {
      const payload = delivery.payload as Payload;
      const a = await auth();
      const starting = selectors as Selector[];
      const kept = starting.flatMap((s) => listenLabel(s) ?? []);
      const added = [...new Set(kept.filter((l) => !hasLabel(delivery.data.labels, l)))];
      // A mention that starts a run moves listening to the agents it starts.
      const mentioned = starting.some((s) => s.mention && newlyMentions(delivery.data, s.mention));
      const removed = mentioned
        ? [...new Set((all as Selector[]).flatMap((s) => listenLabel(s) ?? []))].filter(
            (l) => !hasLabel(kept, l) && hasLabel(delivery.data.labels, l),
          )
        : [];
      await Promise.all([
        reactEyes(a, delivery.repo, { issue: payload.issue.number, comment: payload.comment?.id }),
        added.length ? addLabels(a, delivery.repo, payload.issue.number, added) : undefined,
        ...removed.map((l) => removeLabel(a, delivery.repo, payload.issue.number, l)),
      ]);
    },

    async answered(delivery) {
      const payload = delivery.payload as Payload;
      await unreactEyes(await auth(), delivery.repo, { issue: payload.issue.number, comment: payload.comment?.id });
    },

    async reply(thread, text, message, footer) {
      const { repo, issue, agent } = thread as Thread;
      const body = agent ? `${agentMarker(agent)}\n${text}` : text;
      const replace = message === undefined ? undefined : Number(message);
      return String(await comment(await auth(), repo, { issue }, body, Number.isInteger(replace) ? replace : undefined, footer));
    },

    async remove(thread, message) {
      const id = Number(message);
      if (Number.isInteger(id)) await deleteComment(await auth(), (thread as Thread).repo, id);
    },

    async token(repo, permissions) {
      return repoToken(await auth(), repo, permissions);
    },

    async repos() {
      return installedRepos(await auth());
    },

    async signInUrl(state, redirect) {
      return signInUrl(ctx.value(CHANNEL_VALUES.clientId), state, redirect);
    },

    async signIn(code, redirect) {
      return signIn({ clientId: ctx.value(CHANNEL_VALUES.clientId), clientSecret: await ctx.secret(CHANNEL_SECRETS.clientSecret) }, code, redirect);
    },

    async canTrigger(selector, delivery, { login, id }) {
      const person: Author = { login, id: Number(id), bot: false, write: false };
      await resolveRoles(metadataToken(await auth(), delivery.repo), delivery.repo, [person]);
      return (await checkAuthor((selector as Selector).from, person, teamCheck(auth))).result === "allowed";
    },

    async matchRole(who, person, repos) {
      return matchRole(auth, who as AuthorSet | AuthorSet[], person, repos);
    },
  };
};

const GITHUB_API = "https://api.github.com";

/**
 * Sets the App's webhook to `url`, with the webhook secret derived from the
 * root key. It authenticates as the App with its private key.
 */
const setWebhookConfig = async ({
  appId,
  privateKey,
  rootKey,
  url,
}: {
  appId: string;
  privateKey: string;
  rootKey: string;
  url: string;
}) => {
  const response = await fetch(`${GITHUB_API}/app/hook/config`, {
    method: "PATCH",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${await appJwt(appId, privateKey)}`,
      "Content-Type": "application/json",
      "User-Agent": "notation-factory-router",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: JSON.stringify({
      url,
      content_type: "json",
      insecure_ssl: "0",
      secret: await webhookSecret(rootKey, appId),
    }),
  });
  if (!response.ok) {
    throw new Error(
      `GitHub PATCH /app/hook/config for App ${appId} failed with status ${response.status}: ${await response.text()}`,
    );
  }
};

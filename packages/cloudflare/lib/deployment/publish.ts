import { buildsFor, createTrigger, recoverStart, startBuild, startRejected } from "./builds.ts";
import type { Intent, Journal, Source, Target, WatchedBuild } from "./protocol.ts";
import type { GitRemote } from "./source-commit.ts";

type Publish = {
  source: Source;
  repo: string;
  ref: string;
  tag: string;
  repoId: string;
  trigger?: string;
  remote: GitRemote;
  verify: (trigger?: string) => Promise<unknown>;
  journal: Journal;
  target: Target;
  token: string;
};

/** Only a first push needs a manual start. All subsequent pushes start a build by themselves. */
export const publish = async (params: Publish) => {
  const { source, repo, ref, tag, repoId, remote, journal, target, token } = params;
  const { worker, container, hash } = source;
  let { trigger } = params;
  const receipt = await journal({ op: "read", worker });
  if (receipt.deleting) throw new Error(`Deletion of ${worker} is unfinished.`);
  if (!receipt.pending && receipt.hash === hash && trigger) return trigger;
  const head = await remote.head();

  const finish = async (intent: Intent) => {
    if (!trigger) {
      if (!intent.manual || intent.starting) throw new Error(`The trigger for ${worker} disappeared.`);
      await params.verify();
      await journal({ op: "pin", worker, pins: {}, creating: "trigger" });
      trigger = await createTrigger(token, target, worker, tag, repoId);
      await journal({ op: "pin", worker, pins: { trigger } });
    }
    const build: WatchedBuild = {
      worker, container, tag, repoId, trigger, repo: intent.repo, ref: intent.ref, commit: intent.commit, hash: intent.hash,
    };
    if (intent.manual) {
      const list = () => buildsFor(token, target.accountId, tag);
      if (intent.starting) {
        build.build = recoverStart(await list(), intent.starting, trigger, intent.commit);
      } else {
        const before = (await list()).map((b) => b.build_uuid);
        await params.verify(trigger);
        const starting = { before, since: Date.now() };
        await journal({ op: "reserve", intent: { ...intent, trigger, starting } });
        try {
          build.build = await startBuild(token, target.accountId, trigger, intent.commit);
        } catch (error) {
          if (startRejected(error)) {
            await journal({ op: "reserve", intent: { ...intent, trigger } });
          }
          throw error;
        }
        build.build ??= recoverStart(await list(), starting, trigger, intent.commit);
      }
    }
    await journal({ op: "accept", build });
    return trigger;
  };

  const push = async (intent: Intent, prepared: Awaited<ReturnType<GitRemote["prepare"]>>) => {
    if (prepared.commit !== intent.commit) throw new Error(`Cannot reproduce the interrupted commit for ${worker}.`);
    await params.verify(trigger);
    const current = await remote.head();
    if (current === intent.previous) await prepared.push();
    else if (current !== intent.commit) throw new Error(`Artifacts main for ${worker} changed before the push.`);
    return finish(intent);
  };

  // A previous request may have ended anywhere between a push and its durable watch.
  const pending = receipt.pending;
  if (pending) {
    if (pending.tag !== tag || pending.repoId !== repoId || pending.container !== container ||
      pending.repo.toLowerCase() !== repo.toLowerCase() || (pending.trigger && pending.trigger !== trigger)) {
      throw new Error(`The interrupted build for ${worker} belongs to a different deployment.`);
    }
    if (head === pending.commit && pending.manual && !pending.starting && pending.hash !== hash) {
      await journal({ op: "cancel", worker, commit: pending.commit, head });
    } else if (head === pending.commit) {
      const id = await finish(pending);
      if (pending.hash === hash) return id;
    } else if (pending.starting || head !== pending.previous) {
      throw new Error(`Artifacts main for ${worker} changed during an interrupted build.`);
    } else if (pending.hash === hash) {
      const prepared = await remote.prepare(source, pending.nonce, pending.timestamp);
      return push(pending, prepared);
    } else {
      const restored = await journal({ op: "cancel", worker, commit: pending.commit, head });
      if (trigger && restored.hash === hash) return trigger;
    }
  } else if (receipt.commit && head !== receipt.commit) {
    throw new Error(`Artifacts main for ${worker} no longer matches the last Factory push.`);
  }

  const nonce = crypto.randomUUID();
  const timestamp = Math.floor(Date.now() / 1000);
  const prepared = await remote.prepare(source, nonce, timestamp);
  const intent: Intent = {
    worker, container, tag, repoId, repo, ref, hash, nonce, timestamp,
    ...(trigger && { trigger }), commit: prepared.commit, previous: head, manual: !trigger,
  };
  await journal({ op: "reserve", intent });
  return push(intent, prepared);
};

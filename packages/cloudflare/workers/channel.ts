import { WorkerEntrypoint } from "cloudflare:workers";
import type {
  BuildCheck,
  ConversationTrigger,
  Delivery,
  FactoryStatus,
  JobAction,
  MatchPurpose,
  Operator,
} from "@notation/factory/router";
import { channel } from "factory:channel";
import { context, type Env } from "./context.ts";

/** One connection's channel, which the router calls over its service binding. */
export default class ChannelWorker extends WorkerEntrypoint<Env> {
  // Cloudflare refuses a Worker whose default export has no event handler,
  // and RPC methods don't count as one.
  fetch() {
    return new Response("not found", { status: 404 });
  }

  receive(request: Request) {
    return channel(context(this.env)).receive(request);
  }

  // A router deployed before `selectors` existed passes none.
  match(selector: unknown, delivery: Delivery<unknown>, selectors: unknown[] = [], purpose?: MatchPurpose) {
    return channel(context(this.env)).match(selector, delivery, selectors, purpose);
  }

  job(repo: string, action: JobAction) {
    const { job } = channel(context(this.env));
    if (!job) throw new Error("This connection cannot run jobs.");
    return job(repo, action);
  }

  sync(url: string) {
    return channel(context(this.env)).sync(url);
  }

  read(repo: string, dir: string, ref?: string) {
    const { read } = channel(context(this.env));
    if (!read) throw new Error("This connection's channel can't read repos.");
    return read(repo, dir, ref);
  }

  writeStatus(repo: string, status: FactoryStatus) {
    const { writeStatus } = channel(context(this.env));
    if (!writeStatus) throw new Error("This connection's channel can't write a repo's status.");
    return writeStatus(repo, status);
  }

  writeCheck(repo: string, ref: string, check: BuildCheck) {
    const { writeCheck } = channel(context(this.env));
    if (!writeCheck) throw new Error("This connection's channel can't write checks.");
    return writeCheck(repo, ref, check);
  }

  conversation(delivery: Delivery<unknown>, trigger: ConversationTrigger) {
    const { conversation } = channel(context(this.env));
    if (!conversation) throw new Error("This connection's channel can't start runs.");
    return conversation(delivery, trigger);
  }

  messages(thread: unknown) {
    const { messages } = channel(context(this.env));
    if (!messages) throw new Error("This connection's channel can't read threads.");
    return messages(thread);
  }

  async acknowledge(delivery: Delivery<unknown>, selectors: unknown[], all: unknown[] = []) {
    await channel(context(this.env)).acknowledge?.(delivery, selectors, all);
  }

  async answered(delivery: Delivery<unknown>) {
    await channel(context(this.env)).answered?.(delivery);
  }

  reply(thread: unknown, text: string, message?: string, footer?: string) {
    const { reply } = channel(context(this.env));
    if (!reply) throw new Error("This connection's channel can't reply.");
    return reply(thread, text, message, footer);
  }

  async remove(thread: unknown, message: string) {
    const { remove } = channel(context(this.env));
    if (!remove) throw new Error("This connection's channel can't delete messages.");
    await remove(thread, message);
  }

  token(repo: string, permissions: Record<string, "read" | "write">) {
    const { token } = channel(context(this.env));
    if (!token) throw new Error("This connection's channel can't mint tokens.");
    return token(repo, permissions);
  }

  async checkToken(repo: string, permissions: Record<string, "read" | "write">) {
    return channel(context(this.env)).checkToken?.(repo, permissions);
  }

  repos() {
    const { repos } = channel(context(this.env));
    if (!repos) throw new Error("This connection's channel can't list repos.");
    return repos();
  }

  signInUrl(state: string, redirect?: string) {
    const { signInUrl } = channel(context(this.env));
    if (!signInUrl) throw new Error("This connection's channel can't sign people in.");
    return signInUrl(state, redirect);
  }

  signIn(code: string, redirect?: string) {
    const { signIn } = channel(context(this.env));
    if (!signIn) throw new Error("This connection's channel can't sign people in.");
    return signIn(code, redirect);
  }

  canTrigger(selector: unknown, delivery: Delivery<unknown>, person: Operator) {
    const { canTrigger } = channel(context(this.env));
    if (!canTrigger) throw new Error("This connection's channel can't check who may trigger an agent.");
    return canTrigger(selector, delivery, person);
  }

  matchRole(who: unknown, person: Operator, repos: string[]) {
    const { matchRole } = channel(context(this.env));
    if (!matchRole) throw new Error("This connection's channel can't check roles.");
    return matchRole(who, person, repos);
  }
}

import { DurableObject } from "cloudflare:workers";
import type { Claim, JournalOperation } from "../lib/deployment/protocol.ts";
import { BuildJournal } from "./build-journal.ts";
import { BuildReports, journalQueue } from "./build-reports.ts";
import { settingsOf } from "./outposts.ts";
import { type DeploymentEnv, deployments } from "./outpost-deployment.ts";

/**
 * Watches the builds that the deployer started, and reports each one's
 * progress to the router's `/builds` route. The deployer hosts one object.
 */
export class BuildWatch extends DurableObject<DeploymentEnv> {
  #journal = new BuildJournal(this.ctx.storage, this.env.FACTORY_KV);
  #serialize = journalQueue();

  journal(operation: JournalOperation) {
    return this.#serialize(() => this.#journal.handle(operation));
  }

  approve(claim: Claim) {
    return this.#serialize(() => this.#journal.approve(claim));
  }

  adopt(worker: string, hash: string) {
    return this.#serialize(() => this.#journal.adopt(worker, hash));
  }

  async alarm() {
    const [settings, token, key] = await Promise.all([
      settingsOf(this.env),
      this.env.CLOUDFLARE_BUILDS_TOKEN.get(),
      this.env.FACTORY_ROOT_KEY.get(),
    ]);
    await new BuildReports(this.#journal, settings, token, key, this.#serialize,
      (build) => deployments(this.env).retry(build)).alarm();
  }
}

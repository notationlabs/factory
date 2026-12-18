import * as cloudflare from "@notation/factory-cloudflare";
import { sources } from "@notation/std/resources";
import { CodeHost } from "./code-host.ts";

const vault = new cloudflare.Vault("vault");
const router = new cloudflare.Router("router", { vault });

const webhookKey = new sources.Env("webhook-key", { config: { key: "E2E_WEBHOOK_KEY" } });
new CodeHost("code-host", {
  router,
  webhookKey: vault.secret({ id: "webhook-key", value: webhookKey.credentials.value }),
});

const stateToken = new sources.Env("state-token", { config: { key: "NOTATION_STATE_TOKEN" } });
new cloudflare.Deployer("deployer", {
  router,
  vault,
  state: {
    name: process.env.E2E_STATE_STORE!,
    token: vault.secret({ id: "state-token", value: stateToken.credentials.value }),
  },
});

import * as claude from "@notation/factory-claude";
import * as cloudflare from "@notation/factory-cloudflare";
import * as codex from "@notation/factory-codex";
import * as droid from "@notation/factory-droid";
import * as github from "@notation/factory-github";
import { sqlite } from "@notation/core/config";
import { sources } from "@notation/std/resources";

const vault = new cloudflare.Vault("vault");

const router = new cloudflare.Router("router", { vault });

// Without an `org`, the App belongs to the GitHub account that creates it.
const gh = new github.Connection("gh", { router });

new github.CodeHost("github", {
  allow: [{ owner: "djgrant", repo: "notation-factory-test-outpost-1" }],
  connection: gh,
});

new github.OperatorAuth("operators", {
  users: ["djgrant"],
  connection: gh,
});

const claudeToken = new sources.Env("claude-oauth-token", {
  config: { key: "CLAUDE_CODE_OAUTH_TOKEN", track: "scrypt" },
});

const claudeAccount = new claude.Account("claude", {
  auth: vault.secret({
    id: "claude-oauth-token",
    value: claudeToken.credentials.value,
  }),
});

const codexAuth = new sources.Env("codex-auth", {
  config: { key: "CODEX_AUTH_JSON", track: "scrypt" },
});

const codexAccount = new codex.Account("codex", {
  auth: vault.secret({
    id: "codex-auth",
    value: codexAuth.credentials.value,
  }),
});

const droidKey = new sources.Env("factory-api-key", {
  config: { key: "FACTORY_API_KEY", track: "scrypt" },
});

const droidAccount = new droid.Account("droid", {
  auth: vault.secret({
    id: "factory-api-key",
    value: droidKey.credentials.value,
  }),
});

new cloudflare.Deployer("deployer", {
  router,
  vault,
  // For this test hub only. In production, pass the name and token of a remote
  // state store.
  state: sqlite(),
  accounts: [claudeAccount, codexAccount, droidAccount],
  regions: ["WEUR"],
});

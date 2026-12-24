import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { adoptApp } from "./app.ts";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

/** Runs `body` with a GitHub that has the App `factory` with ID 7, whose client secret is `right`, and no browser. */
const withGithub = async (body: (page: Promise<string>, logs: string[]) => Promise<void>) => {
  const bin = mkdtempSync(join(tmpdir(), "no-browser-"));
  for (const name of ["open", "xdg-open"]) {
    writeFileSync(join(bin, name), "#!/bin/sh\n");
    chmodSync(join(bin, name), 0o755);
  }
  const before = { fetch: globalThis.fetch, error: console.error, path: process.env.PATH, token: process.env.GH_TOKEN };
  process.env.PATH = `${bin}${delimiter}${before.path}`;
  process.env.GH_TOKEN = "gh-token";
  const logs: string[] = [];
  let opened!: (page: string) => void;
  const page = new Promise<string>((resolve) => (opened = resolve));
  console.error = (line: string) => {
    logs.push(line);
    const url = line.match(/http:\/\/localhost:\d+\//)?.[0];
    if (url) opened(url);
  };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.hostname === "localhost") return before.fetch(input, init);
    if (url.pathname === "/apps/factory") {
      return Response.json({ id: 7, client_id: "client", owner: { login: "Acme" }, permissions: { issues: "write" }, events: ["push"] });
    }
    if (url.pathname === "/app") return Response.json({ id: 7 });
    if (url.pathname === "/login/oauth/access_token") {
      const { client_secret } = JSON.parse(String(init?.body));
      return Response.json({ error: client_secret === "right" ? "bad_verification_code" : "incorrect_client_credentials" });
    }
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;
  try {
    await body(page, logs);
  } finally {
    globalThis.fetch = before.fetch;
    console.error = before.error;
    process.env.PATH = before.path;
    if (before.token === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = before.token;
  }
};

const send = (page: string, fields: { state: string; key: string; secret: string }) => {
  const form = new FormData();
  form.set("state", fields.state);
  form.set("privateKey", new Blob([fields.key]), "factory.pem");
  form.set("clientSecret", fields.secret);
  return fetch(page, { method: "POST", body: form });
};

test("adopting an App takes its private key and client secret from a local page, once GitHub accepts both", async () => {
  await withGithub(async (opened, logs) => {
    const adopted = adoptApp({ slug: "factory", org: "acme", events: ["push"], permissions: { issues: "read" }, restartUrl: "https://hub.test/restart/callback" });
    const page = await opened;
    const html = await (await fetch(page)).text();
    assert.match(html, /https:\/\/github\.com\/organizations\/acme\/settings\/apps\/factory"/);
    assert.match(html, /https:\/\/hub\.test\/restart\/callback/);
    const state = html.match(/name="state" value="(\w+)"/)![1]!;

    assert.equal((await send(page, { state: "other", key: privateKey, secret: "right" })).status, 403);
    const noKey = await send(page, { state, key: "not a key", secret: "right" });
    assert.equal(noKey.status, 400);
    assert.match(await noKey.text(), /refused the private key/);
    assert.match(await (await send(page, { state, key: privateKey, secret: "wrong" })).text(), /refused the client secret/);

    assert.equal((await send(page, { state, key: privateKey, secret: "right" })).status, 200);
    assert.deepEqual(await adopted, { id: "7", clientId: "client", privateKey: privateKey.trim(), clientSecret: "right" });
    assert.ok(!logs.join().includes("PRIVATE KEY") && !logs.join().includes("right"));
  });
});

test("an App of another owner isn't adopted", async () => {
  await withGithub(async () => {
    await assert.rejects(adoptApp({ slug: "factory", org: "other" }), /belongs to Acme, not to other/);
  });
});

import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { comment, commentText, forgetTokens, githubRetry, isTeamMember, readDir, sharedRepoToken, sourceChanges, tokenProblem } from "./repos.ts";

githubRetry.delays = [0, 0];

const repository = { full_name: "acme/api", default_branch: "main" };

test("a push to the default branch changes the repo at the pushed commit", () => {
  assert.deepEqual(sourceChanges("push", { ref: "refs/heads/main", after: "abc", repository }), [
    { repo: "acme/api", ref: "abc" },
  ]);
});

test("a push to another branch, or a deleted default branch, changes nothing", () => {
  assert.equal(sourceChanges("push", { ref: "refs/heads/feature", after: "abc", repository }), undefined);
  assert.equal(sourceChanges("push", { ref: "refs/heads/main", deleted: true, repository }), undefined);
});

test("an install adds its repos, and an uninstall removes them", () => {
  const repositories = [{ full_name: "acme/api" }, { full_name: "acme/web" }];
  assert.deepEqual(sourceChanges("installation", { action: "created", repositories }), [
    { repo: "acme/api" },
    { repo: "acme/web" },
  ]);
  assert.deepEqual(sourceChanges("installation", { action: "deleted", repositories }), [
    { repo: "acme/api", removed: true },
    { repo: "acme/web", removed: true },
  ]);
  assert.deepEqual(sourceChanges("installation", { action: "new_permissions_accepted", repositories }), [
    { repo: "acme/api" },
    { repo: "acme/web" },
  ]);
});

test("repos added to and removed from an install change", () => {
  assert.deepEqual(
    sourceChanges("installation_repositories", {
      action: "added",
      repositories_added: [{ full_name: "acme/api" }],
      repositories_removed: [{ full_name: "acme/old" }],
    }),
    [{ repo: "acme/api" }, { repo: "acme/old", removed: true }],
  );
});

test("other events change nothing", () => {
  assert.equal(sourceChanges("issue_comment", { action: "created", repository }), undefined);
});

test("reading a directory notes which of its files the repo marks executable", async () => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const tree = [
    { path: ".factory/infra.ts", mode: "100644", type: "blob", sha: "a" },
    { path: ".factory/bin/start", mode: "100755", type: "blob", sha: "b" },
    { path: "README.md", mode: "100755", type: "blob", sha: "c" },
  ];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const { pathname } = new URL(String(input instanceof Request ? input.url : input));
    if (pathname.endsWith("/installation")) return Response.json({ id: 1 });
    if (pathname.endsWith("/access_tokens")) return Response.json({ token: "t" });
    if (pathname.includes("/commits/")) return Response.json({ sha: "abc", commit: { tree: { sha: "root" } } });
    if (pathname.includes("/git/trees/")) return Response.json({ truncated: false, tree });
    const blob = pathname.match(/\/git\/blobs\/(\w+)$/);
    if (blob) return new Response(`content ${blob[1]}`);
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;
  try {
    const read = await readDir({ appId: "123", privateKey }, "acme/api", ".factory", "abc");
    assert.deepEqual(read, {
      ref: "abc",
      files: { "infra.ts": "content a", "bin/start": "content b" },
      executables: ["bin/start"],
    });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a comment that is too long is cut before its footer, which stays whole", () => {
  assert.equal(commentText("hello", "footer"), "hello\n\nfooter");
  assert.equal(commentText("hello"), "hello");
  const text = commentText("x".repeat(70_000), "| Session ID | `k7m2q9` |");
  assert.equal(text.length, 65_536);
  assert.ok(text.endsWith("x\n\n…(cut)\n\n| Session ID | `k7m2q9` |"));
});

const testKey = () =>
  generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  }).privateKey;

test("a token's problem names the page that fixes it, unless only the hub's config can", async () => {
  const privateKey = testKey();
  const realFetch = globalThis.fetch;
  const page = "https://github.com/organizations/acme/settings/installations/7";
  const problem = async (installation: object | undefined, held: object = { checks: "write" }) => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const { pathname } = new URL(String(input instanceof Request ? input.url : input));
      if (pathname === "/app") return Response.json({ slug: "factory", permissions: held });
      if (installation && pathname === "/repos/acme/api/installation") return Response.json({ html_url: page, ...installation });
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;
    return tokenProblem({ appId: "123", privateKey }, "acme/api", { checks: "read" });
  };
  try {
    assert.equal(await problem({ permissions: { checks: "write" } }), undefined);
    assert.deepEqual(await problem(undefined), {
      error: "The GitHub App factory isn't installed on acme/api.",
      fix: "https://github.com/apps/factory/installations/new",
    });
    assert.deepEqual(await problem({ permissions: { checks: "read" }, suspended_at: "2026-01-01" }), {
      error: "The GitHub App's installation on acme/api is suspended.",
      fix: page,
    });
    assert.deepEqual(await problem({ permissions: {} }), {
      error: "The GitHub App factory's installation on acme/api hasn't accepted checks: read.",
      fix: page,
    });
    const unset = await problem({ permissions: {} }, {});
    assert.match(unset!.error, /doesn't have checks: read\. .*github\.Connection/);
    assert.equal(unset!.fix, undefined);
  } finally {
    globalThis.fetch = realFetch;
  }
});

/**
 * Runs `body` with a GitHub whose token mints answer `mint`, and counts the
 * mints and the installation lookups. A membership check answers `member`.
 */
const withMints = async (
  mint: () => Response,
  body: (mints: () => number, lookups: () => number) => Promise<void>,
  member: () => Response = () => Response.json({ state: "active" }),
) => {
  const realFetch = globalThis.fetch;
  let mints = 0;
  let lookups = 0;
  forgetTokens();
  globalThis.fetch = (async (input: string | URL | Request) => {
    const { pathname } = new URL(String(input instanceof Request ? input.url : input));
    if (pathname.endsWith("/installation")) {
      lookups++;
      return Response.json({ id: 7 });
    }
    if (pathname.endsWith("/access_tokens")) {
      mints++;
      return mint();
    }
    if (pathname.includes("/memberships/")) return member();
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;
  try {
    await body(() => mints, () => lookups);
  } finally {
    globalThis.fetch = realFetch;
  }
};

test("the repos and teams of one installation share its token until 5 minutes before it expires", async () => {
  const auth = { appId: "123", privateKey: testKey() };
  let expires = Date.now() + 60 * 60 * 1000;
  await withMints(
    () => Response.json({ token: `t${expires}`, expires_at: new Date(expires).toISOString() }),
    async (mints) => {
      const first = await sharedRepoToken(auth, "acme/api", { metadata: "read" });
      assert.equal(await sharedRepoToken(auth, "acme/web", { metadata: "read" }), first);
      assert.equal(mints(), 1);
      assert.equal(await isTeamMember(auth, "acme/core", "bob"), true);
      assert.equal(await isTeamMember(auth, "acme/ops", "carol"), true);
      assert.equal(mints(), 2);
      forgetTokens();
      expires = Date.now() + 4 * 60 * 1000;
      await sharedRepoToken(auth, "acme/api", { metadata: "read" });
      await sharedRepoToken(auth, "acme/api", { metadata: "read" });
      assert.equal(mints(), 4, "a token that expires within 5 minutes isn't reused");
    },
  );
});

test("a team check on an installation without Members read says that the permission is missing, and isn't kept", async () => {
  const auth = { appId: "123", privateKey: testKey() };
  let granted = false;
  await withMints(
    () =>
      granted
        ? Response.json({ token: "t", expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString() })
        : new Response("The permissions requested are not granted to this installation.", { status: 422 }),
    async () => {
      await assert.rejects(isTeamMember(auth, "acme/core", "bob"), /doesn't have the organization permission Members read/);
      granted = true;
      assert.equal(await isTeamMember(auth, "acme/core", "bob"), true);
    },
  );
});

test("a repo's and an org's installation IDs are looked up once and kept", async () => {
  const auth = { appId: "123", privateKey: testKey() };
  await withMints(
    () => Response.json({ token: "t", expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString() }),
    async (_mints, lookups) => {
      await sharedRepoToken(auth, "acme/api", { metadata: "read" });
      await sharedRepoToken(auth, "acme/api", { metadata: "read" });
      await isTeamMember(auth, "acme/core", "bob");
      await isTeamMember(auth, "acme/ops", "bob");
      assert.equal(lookups(), 2);
    },
  );
});

test("a cached token that GitHub answers 401 to is minted again", async () => {
  const auth = { appId: "123", privateKey: testKey() };
  let revoked = true;
  await withMints(
    () => Response.json({ token: "t", expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString() }),
    async (mints) => {
      await assert.rejects(isTeamMember(auth, "acme/core", "bob"), /status 401/);
      revoked = false;
      assert.equal(await isTeamMember(auth, "acme/core", "bob"), true);
      assert.equal(mints(), 2);
    },
    () => (revoked ? new Response("Bad credentials", { status: 401 }) : Response.json({ state: "active" })),
  );
});

/** Runs `body` with GitHub answering each request with the next of `answers` for its method, and counts the requests by method. */
const withAnswers = async (answers: Record<string, (() => Response)[]>, body: (sent: Record<string, number>) => Promise<void>) => {
  const realFetch = globalThis.fetch;
  const sent: Record<string, number> = {};
  forgetTokens();
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(input instanceof Request ? input.url : input));
    const method = init?.method ?? "GET";
    if (pathname.endsWith("/access_tokens")) return Response.json({ token: "t" });
    const key = `${method} ${pathname.endsWith("/installation") ? "installation" : "comments"}`;
    const queue = answers[key] ?? [];
    const answer = queue[sent[key] ?? 0] ?? queue.at(-1)!;
    sent[key] = (sent[key] ?? 0) + 1;
    return answer();
  }) as typeof fetch;
  try {
    await body(sent);
  } finally {
    globalThis.fetch = realFetch;
  }
};

const status = (code: number) => () => new Response(`error code: ${code}`, { status: code });

test("a GET that fails on its way to GitHub, or that GitHub fails, is sent again", async () => {
  const auth = { appId: "123", privateKey: testKey() };
  await withAnswers({ "GET installation": [status(525), status(502), () => Response.json({ id: 7 })] }, async (sent) => {
    assert.equal(await sharedRepoToken(auth, "acme/api", { metadata: "read" }), "t");
    assert.equal(sent["GET installation"], 3);
  });
});

test("a GET that keeps failing fails with GitHub's last answer, after 3 tries", async () => {
  const auth = { appId: "123", privateKey: testKey() };
  await withAnswers({ "GET installation": [status(525)] }, async (sent) => {
    await assert.rejects(sharedRepoToken(auth, "acme/api", { metadata: "read" }), /status 525/);
    assert.equal(sent["GET installation"], 3);
  });
});

test("a comment is sent again only when GitHub didn't get it", async () => {
  const auth = { appId: "123", privateKey: testKey() };
  const created = () => Response.json({ id: 9 }, { status: 201 });
  await withAnswers({ "GET installation": [() => Response.json({ id: 7 })], "POST comments": [status(522), created] }, async (sent) => {
    assert.equal(await comment(auth, "acme/api", { issue: 1 }, "hi"), 9);
    assert.equal(sent["POST comments"], 2);
  });
  await withAnswers({ "GET installation": [() => Response.json({ id: 7 })], "POST comments": [status(502), created] }, async (sent) => {
    await assert.rejects(comment(auth, "acme/api", { issue: 1 }, "hi"), /status 502/);
    assert.equal(sent["POST comments"], 1);
  });
});

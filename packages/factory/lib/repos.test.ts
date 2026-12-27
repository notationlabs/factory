import assert from "node:assert/strict";
import { test } from "node:test";
import { issueRepo, allowsRepo, reposOverlap } from "./repos.ts";

test("a pattern without a repo allows every repo of its owner, whatever the case", () => {
  assert.equal(allowsRepo([{ owner: "acme" }], "Acme/Web"), true);
  assert.equal(allowsRepo([{ owner: "acme", repo: "web" }], "acme/WEB"), true);
  assert.equal(allowsRepo([{ owner: "acme", repo: "web" }], "acme/api"), false);
  assert.equal(allowsRepo([{ owner: "acme" }], "other/web"), false);
});

test("patterns overlap when one repo matches both", () => {
  assert.equal(reposOverlap([{ owner: "acme" }], [{ owner: "ACME", repo: "web" }]), true);
  assert.equal(reposOverlap([{ owner: "acme", repo: "web" }], [{ owner: "acme", repo: "Web" }]), true);
  assert.equal(reposOverlap([{ owner: "acme", repo: "web" }], [{ owner: "acme", repo: "api" }]), false);
  assert.equal(reposOverlap([{ owner: "acme" }], [{ owner: "other" }]), false);
});

test("issueRepo gives the hub's name of a repo only to the repos that may create issues there", () => {
  const rules = [{ repo: "acme/Docs", from: [{ owner: "acme", repo: "api" }] }, { repo: "acme/web", from: [{ owner: "other" }] }];
  assert.equal(issueRepo(rules, "Acme/API", "acme/docs"), "acme/Docs");
  assert.equal(issueRepo(rules, "acme/site", "acme/docs"), undefined);
  assert.equal(issueRepo(rules, "acme/api", "acme/web"), undefined);
  assert.equal(issueRepo(rules, "acme/api", "acme/api"), undefined);
  assert.equal(issueRepo(undefined, "acme/api", "acme/docs"), undefined);
});

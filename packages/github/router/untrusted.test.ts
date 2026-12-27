import assert from "node:assert/strict";
import { test } from "node:test";
import { codeBlock, inert, inertWithin, plainTitle } from "./untrusted.ts";

const Z = "&#8203;";

test("mentions, references and HTML outside of code have no effect", () => {
  for (const [text, safe] of [
    ["ask @alice or @acme/core", `ask @${Z}alice or @${Z}acme/core`],
    ["closes #12, acme/api#12 and GH-12", `closes #${Z}12, acme/api#${Z}12 and GH-${Z}12`],
    ["see acme/api/issues/12 and acme/api/commit/abcdef1", `see acme/api/issues/${Z}12 and acme/api/commit/${Z}abcdef1`],
    ["acme/api@abcdef1", `acme/api@${Z}abcdef1`],
    ["<!-- hidden --> <img src=x>", "&lt;!-- hidden --> &lt;img src=x>"],
    ["&#64;alice", `&amp;#${Z}64;alice`],
    ["\\`@alice`", "&#92;`@alice`"],
    ["`a @alice", `&#96;a @${Z}alice`],
    ["a\u200Bb\u{E0041}\u202Ec", "abc"],
    ["- ~~~\n- @alice", `- &#126;&#126;&#126;\n- @${Z}alice`],
  ] as const) assert.equal(inert(text), safe);
});

test("links still work, but don't refer to the issue that they open", () => {
  for (const [text, safe] of [
    ["https://github.com/acme/api/issues/12#issuecomment-3", "https://redirect.github.com/acme/api/issues/%312#issuecomment-3"],
    ["[a](https://WWW.GitHub.com/acme/api/pull/12)", "&#91;a&#93;(https://redirect.github.com/acme/api/pull/%312)"],
    ["https://github.com./acme/api/commit/abc", "https://redirect.github.com/acme/api/commit/%61bc"],
    ["https://docs.github.com/en/rest", "https://docs.github.com/en/rest"],
    ["https://www.npmjs.com/package/@acme/api?a=1&b=2", "https://www.npmjs.com/package/%40acme/api?a=1&amp;b=2"],
  ] as const) assert.equal(inert(text), safe);
});

test("code stays as it is, and nothing in it can end its block", () => {
  assert.equal(inert("use `@acme/api#1` here"), "use `@acme/api#1` here");
  assert.equal(inert("text\n```ts\nimport '@acme/api'; // <a> #1\n```\nend"), "text\n\n```ts\nimport '@acme/api'; // <a> #1\n```\n\nend");
  // Another kind of fence, or a shorter one, is a part of the code. A block without an end goes to the end of the text.
  assert.equal(inert("~~~\n```\n@alice\n````\n~~~\n@bob"), `\`\`\`\`\`\n\`\`\`\n@alice\n\`\`\`\`\n\`\`\`\`\`\n\n@${Z}bob`);
  assert.equal(inert("````\n```\n@alice"), "````\n```\n@alice\n````");
  assert.equal(inert("1. a\n   ```js\n   b\n     c\n   ```"), "1. a\n\n```js\nb\n  c\n```");
  assert.equal(inert("```mermaid\na\n```"), "```\na\n```");
  assert.equal(codeBlock("a ```` b"), "`````\na ```` b\n`````");
});

test("a code span that a table or a link would split isn't code", () => {
  assert.equal(inert("https://a.b/` @alice `"), `https://a.b/&#96; @${Z}alice &#96;`);
  assert.equal(inert("| ` @alice | ` |"), `&#124; &#96; @${Z}alice &#124; &#96; &#124;`);
});

test("a link can't take a part of a code span", () => {
  for (const text of ["[a](`) @alice #1 `", '[a](x "`") @alice #1 `', "x [a](\n`) @alice <b>raw</b> `", "[t][`] @alice #1 `\n\n[`]: `"]) {
    assert.doesNotMatch(inert(text).replace(/`[^`\n]*`/g, ""), /[[\]]/);
  }
});

test("nothing in the text is hidden from people", () => {
  for (const [text, safe] of [
    ["[//]: # (hidden)", "&#91;//&#93;: # (hidden)"],
    ["[^1]: hidden", "&#91;^1&#93;: hidden"],
    ['![ ](https://a.b "hidden")', '!&#91; &#93;(https://a.b "hidden")'],
    ["|a|\n|-|\n|b|hidden|", "&#124;a&#124;\n&#124;-&#124;\n&#124;b&#124;hidden&#124;"],
    ["$\\phantom{hidden}$", `${Z}$${Z}&#92;phantom{hidden}${Z}$${Z}`],
    ["\u{1BCA0}\u0600\uFE0Fa \u2764\uFE0F\uFE0F", "a \u2764\uFE0F"],
  ] as const) assert.equal(inert(text), safe);
});

test("a text that is hard to read doesn't take long", () => {
  const start = performance.now();
  for (const text of ["@".repeat(15_000) + " x:" + "`a".repeat(7500), "`a ".repeat(10_000), "https://".repeat(3700), "``` `".repeat(6000),
    Array.from({ length: 240 }, (_, i) => "`".repeat(i + 1)).join(" "), "x:`".repeat(10_000)]) inertWithin(text, 60_000);
  assert.ok(performance.now() - start < 5000);
});

test("a long text is cut without ending an escape or a code block in the middle", () => {
  for (const text of ["@".repeat(5000), `\`\`\`\n${"@alice\n".repeat(2000)}`, "&".repeat(5000), "short"]) {
    const cut = inertWithin(text, 2000);
    assert.ok(cut.length <= 2000);
    assert.equal((cut.match(/^```$/gm) ?? []).length % 2, 0);
    assert.doesNotMatch(cut.replace(/```[^]*```/, ""), /@(?!&#8203;)|&(?!amp;|#8203;)/);
  }
  assert.equal(inertWithin("short", 2000), "short");
});

test("a title is a single line of at most 256 characters", () => {
  assert.equal(plainTitle(" a\n\u202Eb\tc "), "a b c");
  assert.equal(plainTitle("a".repeat(300)).length, 256);
});

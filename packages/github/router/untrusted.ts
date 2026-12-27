// Makes markdown that an agent wrote safe to post as the App. GitHub acts on some text in an issue: it notifies people
// who are mentioned, and links issues, pull requests and commits that are referenced, also in other repos. GitHub looks
// for these in the rendered page, so an escaped `&#64;name` still mentions someone. A zero-width space after the `@`
// doesn't.
//
// Markdown can also hide text from people that an agent would read. Links have titles and unused definitions, tables
// drop extra cells, and formulas can be transparent. So links, images, footnotes, tables and formulas show as text.
// A URL is still a link.
//
// Only code blocks keep their text as it is, because GitHub ignores mentions and references in code. Each one is written
// again at the margin with a fence that nothing in it can end. It isn't safe to keep code spans in the same way, because
// GitHub can find other spans in a line than we do. They become `<code>` elements, with their text escaped.

/** Control characters, and characters that a person can't see but that an agent reads. Tabs, line feeds and the end of an emoji stay. */
const INVISIBLE =
  /(?![\t\n]|(?<=\p{Extended_Pictographic})\uFE0F)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/gu;

/** The text without invisible characters. Other spaces become plain ones, because GitHub doesn't always end a URL at them. */
const visible = (text: string) => text.replace(/\r\n?/g, "\n").replace(INVISIBLE, "").replace(/\p{Zs}/gu, " ");

const BREAK = "&#8203;";

const entities = (text: string) => [...text].map((c) => `&#${c.charCodeAt(0)};`).join("");

const percent = (text: string) => [...text].map((c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`).join("");

/** A URL that GitHub makes a link from. It goes on until a space, but we end it at a backtick, which is then escaped. */
const URLS = /(?<![a-z])((?:https?:\/\/|www\.)[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:[/?#][^\s<>`]*)?(?=[\s<>`)*"',;!]|$))/i;

/** A URL that still works, and that GitHub doesn't link to an issue. The pages of redirect.github.com redirect to the same pages of github.com. */
const safeUrl = (url: string) =>
  url
    .replace(/(?:https?:\/\/)?(?:www\.)?(?<=\/\/|\/\/www\.|^www\.)github\.com(?=[/:?#]|$)/gi, "https://redirect.github.com")
    .replace(/[@$[\]|\\]|&(?=#|\w+;)/g, percent)
    // GitHub also links `owner/repo/issues/1`, which isn't a URL.
    .replace(/(#|gh-)(\d)|(\/(?:issues|pulls?|discussions|commits?)\/)(\w)/gi, (_, sign = "", digit = "", path = "", char = "") =>
      sign + path + percent(digit + char));

/** Escapes everything in a text that isn't a URL, and that GitHub would act on or could read as more than formatting. */
const escaped = (text: string) =>
  text.replace(
    /&|<|\$|[\\`[\]|]|~{3,}|@|(?:#|gh-)(?=\d)|ghsa-(?=\w)|\/(?:issues|pulls?|discussions|commits?)\/(?=\w)|(?<![0-9a-z])(?=[0-9a-f]{7,40}(?![0-9a-z]))/gi,
    (match) => {
      if (match === "&") return "&amp;";
      if (match === "<") return "&lt;";
      // GitHub finds formulas in the rendered page too, so a dollar sign needs a break on both sides.
      if (match === "$") return `${BREAK}$${BREAK}`;
      if (/^[\\`[\]|~]/.test(match)) return entities(match);
      return `${match}${BREAK}`;
    },
  );

const mapProse = (text: string, escape: (text: string) => string) =>
  text.split(URLS).map((part, i) => (i % 2 ? safeUrl(part) : escape(part))).join("");

const prose = (text: string) => mapProse(text, escaped);

/** The text of a code span, without formatting. */
const code = (text: string) =>
  `<code>${mapProse(text.replace(/^ (.*\S.*) $/, "$1"), (part) => escaped(part).replace(/[*_~]/g, entities))}</code>`;

/** Escapes a line. It reads the line once, because a crafted line could make a search from each backtick take minutes. */
const inline = (line: string) => {
  let result = "";
  let rest = 0;
  const ticks = [...line.matchAll(/`+/g)].map(({ index, 0: run }) => ({ from: index, to: index + run.length }));
  /** For each run of backticks, the next run with the same length. */
  const next: (number | undefined)[] = [];
  const seen = new Map<number, number>();
  for (let i = ticks.length - 1; i >= 0; i--) {
    const { from, to } = ticks[i]!;
    next[i] = seen.get(to - from);
    seen.set(to - from, i);
  }
  for (let i = 0; i < ticks.length; i++) {
    const end = next[i];
    if (end === undefined) continue;
    result += prose(line.slice(rest, ticks[i]!.from)) + code(line.slice(ticks[i]!.to, ticks[end]!.from));
    rest = ticks[end]!.to;
    i = end;
  }
  return result + prose(line.slice(rest));
};

/** The languages that a code block keeps. The page doesn't show a language, so another one could hide text. GitHub draws some, such as mermaid, as a picture. */
const LANGUAGES = new Set(
  ("bash c cpp cs css diff go graphql hcl html http ini java javascript js json json5 jsonc jsx kotlin markdown md php py python " +
    "rb ruby rust rs sh shell sql swift text toml ts tsx txt typescript xml yaml yml zsh").split(" "),
);

/** `code` as a code block that nothing in it can end. */
export const codeBlock = (code: string, language = "") => {
  let fence = "```";
  for (const [run] of code.matchAll(/`+/g)) if (run.length >= fence.length) fence = `${run}\``;
  return `${fence}${LANGUAGES.has(language.toLowerCase()) ? language : ""}\n${code}\n${fence}`;
};

/** Markdown from an agent, with its formatting and code, but with no HTML, mentions or references. */
export const inert = (text: string) => {
  const lines = visible(text).split("\n");
  const parts: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const [, indent = "", fence, info = ""] = /^([ \t]*)(`{3,}|~{3,})([^`]*)$/.exec(lines[i]!) ?? [];
    if (!fence) {
      parts.push(inline(lines[i]!));
      continue;
    }
    const code: string[] = [];
    for (i++; i < lines.length; i++) {
      const line = lines[i]!.trim();
      if (line.length >= fence.length && line === fence[0]!.repeat(line.length)) break;
      code.push(lines[i]!.startsWith(indent) ? lines[i]!.slice(indent.length) : lines[i]!);
    }
    // The block starts at the margin after a blank line, so it's never part of a list, a quote or a paragraph.
    parts.push("", codeBlock(code.join("\n"), info.trim().split(/\s/)[0]), "");
  }
  return parts.join("\n").trim();
};

const CUT = "\n\n…(cut)";

/** `inert(text)` in at most `room` characters. It cuts the text and not the result, so that a cut can't undo an escape. */
export const inertWithin = (text: string, room: number) => {
  const whole = visible(text).trim();
  // Escapes make the text longer, so more than this doesn't fit.
  const start = whole.slice(0, room);
  const all = inert(start);
  if (start === whole && all.length <= room) return all;
  let result = CUT;
  for (let fits = 0, over = start.length + 1; over - fits > 1;) {
    const middle = Math.floor((fits + over) / 2);
    const cut = `${inert(start.slice(0, middle))}${CUT}`;
    if (cut.length <= room) [fits, result] = [middle, cut];
    else over = middle;
  }
  return result;
};

/** A title in a single line. GitHub doesn't act on mentions or references in titles. */
export const plainTitle = (title: string) => {
  const line = visible(title).replace(/\s+/g, " ").trim();
  return line.length <= 256 ? line : `${line.slice(0, 255).replace(/[\uD800-\uDBFF]$/, "")}…`;
};

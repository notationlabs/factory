// Makes markdown that an agent wrote safe to post as the App. GitHub acts on some text in an issue: it notifies people
// who are mentioned, and links issues, pull requests and commits that are referenced, also in other repos. GitHub looks
// for these in the rendered page, so an escaped `&#64;name` still mentions someone. A zero-width space after the `@`
// doesn't. Code is left as it is, because GitHub ignores mentions and references in it.
//
// The code blocks and code spans that GitHub sees must therefore be the same as the ones found here. So the text is
// written again with only simple blocks and spans, and anything else that could begin or end one is escaped.
//
// Markdown can also hide text from people that an agent would read. Links have titles and unused definitions, tables
// drop extra cells, and formulas can be transparent. So links, images, footnotes, tables and formulas show as text.
// A URL is still a link.

/** Control characters, and characters that a person can't see but that an agent reads. Tabs, line feeds and the end of an emoji stay. */
const INVISIBLE =
  /(?![\t\n]|(?<=\p{Extended_Pictographic})\uFE0F)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/gu;

const visible = (text: string) => text.replace(/\r\n?/g, "\n").replace(INVISIBLE, "");

const BREAK = "&#8203;";

const escaped = (match: string) => {
  if (match === "&") return "&amp;";
  if (match === "<") return "&lt;";
  // GitHub finds formulas in the rendered page too, so a dollar sign needs a break on both sides.
  if (match === "$") return `${BREAK}$${BREAK}`;
  // Backslashes and backticks change how the text after them is read. The tildes could begin a code block.
  if (/^[\\`~[\]|]/.test(match)) return [...match].map((c) => `&#${c.charCodeAt(0)};`).join("");
  return `${match}${BREAK}`;
};

/** What GitHub links to an issue or a commit, up to the character after it. It also links `owner/repo/issues/1`, which isn't a URL. */
const REFERENCE = /(#|\/(?:issues|pulls?|discussions|commits?)\/)(\w)/gi;

const percent = (char: string) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`;

/** A URL that still works, and that GitHub doesn't link to an issue. The pages of redirect.github.com redirect to the same pages of github.com. */
const safeUrl = (url: string) =>
  url
    .replace(/(https?:\/\/)(?:www\.)?github\.com\.?(?=[/:?#]|$)/gi, "$1redirect.github.com")
    .replace(/[@$[\]|\\]/g, percent)
    .replace(REFERENCE, (all, before: string, char: string) => before === "#" && !/\d/.test(char) ? all : `${before}${percent(char)}`);

/** Escapes text outside of code. */
const prose = (text: string) =>
  text
    .split(/(https?:\/\/[^\s<>`]+)/i)
    .map((part, i) => (i % 2 ? safeUrl(part).replace(/&|~{3,}|gh-(?=\d)/gi, escaped)
      : part.replace(/[&<\\`@$[\]|]|~{3,}|#(?=\d)|gh-(?=\d)|\/(?:issues|pulls?|discussions|commits?)\/(?=\w)/gi, escaped)))
    .join("");

/** Escapes a line, except for its code spans. It reads the line once, because a crafted line could make a search from each backtick take minutes. */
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
  // A URL or an email address goes on until a space, and a backtick is then a part of it.
  const links = line.matchAll(/(?:[a-z]:|www\.|@)\S*/gi);
  let link = links.next().value;
  for (let i = 0; i < ticks.length; i++) {
    const { from } = ticks[i]!;
    while (link && link.index + link[0].length <= from) link = links.next().value;
    const end = next[i];
    if (end === undefined || (link && link.index < from)) continue;
    const { to } = ticks[end]!;
    i = end;
    const span = line.slice(from, to);
    result += prose(line.slice(rest, from));
    // A table can have a single column without pipes, and a pipe would end its cell even in a code span.
    result += span.includes("|") ? prose(span) : span;
    rest = to;
  }
  return result + prose(line.slice(rest));
};

/** Languages that GitHub draws as a picture or a formula, and doesn't show as code. */
const DRAWN = new Set(["mermaid", "math", "geojson", "topojson", "stl"]);

/** `code` as a code block that nothing in it can end. */
export const codeBlock = (code: string, language = "") => {
  const longest = Math.max(2, ...[...code.matchAll(/`+/g)].map(([run]) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${language}\n${code}\n${fence}`;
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
    const language = /^\s*([\w+#.-]{1,30})/.exec(info)?.[1] ?? "";
    // The block starts at the margin after a blank line, so it's never part of a list, a quote or a paragraph.
    parts.push("", codeBlock(code.join("\n"), DRAWN.has(language.toLowerCase()) ? "" : language), "");
  }
  return parts.join("\n").trim();
};

const CUT = "\n\n…(cut)";

/** `inert(text)` in at most `room` characters. It cuts the text and not the result, so that a cut can't undo an escape. */
export const inertWithin = (text: string, room: number) => {
  let result = inert(text);
  for (let kept = text; result.length > room;) {
    kept = kept.slice(0, Math.min(kept.length - 1, Math.floor((kept.length * (room - CUT.length)) / result.length)));
    result = `${inert(kept)}${CUT}`;
  }
  return result;
};

/** A title in a single line. GitHub doesn't act on mentions or references in titles. */
export const plainTitle = (title: string) => {
  const line = visible(title).replace(/\s+/g, " ").trim();
  return line.length <= 256 ? line : `${line.slice(0, 255).replace(/[\uD800-\uDBFF]$/, "")}…`;
};

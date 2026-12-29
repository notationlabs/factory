import { styleText } from "node:util";

type Format = Parameters<typeof styleText>[0];

/** Styles text for a stream, with the formats of `styleText`. */
export type Style = (format: Format, text: string) => string;

/**
 * Returns a function that styles text for `stream`. It leaves the text plain
 * when the stream isn't a terminal or NO_COLOR is set.
 */
export const styler =
  (stream: NodeJS.WritableStream): Style =>
  (format, text) =>
    styleText(format, text, { stream });

/** Styles what goes to stdout. */
export const out = styler(process.stdout);

/** Styles what goes to stderr. */
export const err = styler(process.stderr);

export const plain: Style = (_format, text) => text;

// The symbols and colours that the Notation CLI uses, since `factory infra up` prints its output too.
const MARKS = {
  done: ["green", "✓"],
  failed: ["red", "✗"],
  warning: ["yellow", "!"],
  running: ["yellow", "○"],
  deleted: ["red", "-"],
  question: ["cyan", "?"],
} as const;

export type Mark = keyof typeof MARKS;

/** The symbol that starts a line, with a space after it. It's empty in plain text, so that scripts read the same lines as before. */
export const mark = (style: Style, kind: Mark) => {
  const [colour, symbol] = MARKS[kind];
  const styled = style(colour, symbol);
  return styled === symbol ? "" : `${styled} `;
};

/** Colours the commands in `text`, which are in backticks. */
export const commands = (style: Style, text: string) => text.replace(/`[^`\n]+`/g, (command) => style("cyan", command));

/** Prints an error or a warning of Factory's own to stderr. */
export const printProblem = (message: string, kind: "failed" | "warning" = "failed") =>
  console.error(`${mark(err, kind)}${err(kind === "failed" ? "red" : "yellow", "factory:")} ${commands(err, message)}`);

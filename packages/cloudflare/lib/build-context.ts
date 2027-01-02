/** The whole build context, as a scope. */
const EVERYTHING = "";

/**
 * The file or directory of the build context that holds all that `source` of
 * a `COPY` can match. It stops before the first part that isn't a plain name,
 * such as a wildcard or a variable, so it can be wider than the source.
 */
const scopeOf = (source: string) => {
  const parts = source.split("/").filter((part) => part && part !== ".");
  if (parts.includes("..")) return EVERYTHING;
  const end = parts.findIndex((part) => !/^[\w.@+-]+$/.test(part));
  return (end === -1 ? parts : parts.slice(0, end)).join("/");
};

/** The parts of the build context that a Dockerfile's instruction reads. */
const scopesOf = (instruction: string): string[] => {
  const [, name, args] = /^\s*(?:ONBUILD\s+)?(\w+)\s+([\s\S]*)$/i.exec(instruction) ?? [];
  if (!name || !args) return [];
  if (/^RUN$/i.test(name)) {
    const mounts = args.match(/--mount[=\s]\S+/g) ?? [];
    const readsContext = mounts.some((mount) => !/[=,"]from=/.test(mount) && !/type=(cache|secret|ssh|tmpfs)\b/.test(mount));
    return readsContext ? [EVERYTHING] : [];
  }
  if (!/^(COPY|ADD)$/i.test(name)) return [];
  const flags = /^(--\S+\s+)*/.exec(args)![0];
  if (flags.includes("--from=")) return [];
  const paths = args.slice(flags.length).trim();
  let words = paths.split(/\s+/);
  if (paths.startsWith("[")) {
    try {
      words = JSON.parse(paths) as string[];
    } catch {
      return [EVERYTHING];
    }
  }
  // URLs, Git repos and heredocs don't come from the build context.
  return words.slice(0, -1).filter((source) => !/^(https?:\/\/|git@|<<)/.test(source)).map(scopeOf);
};

/**
 * The files among `paths`, which are relative to the build context, that the
 * image of `dockerfile` can depend on. When the Dockerfile doesn't say exactly
 * which files it reads, this includes more files than it needs. It can't see
 * the `ONBUILD` instructions of a base image.
 */
export const contextFiles = (dockerfile: string, paths: string[]): string[] => {
  // Another syntax or escape character would change how to read the rest.
  if (/^#\s*(escape\s*=|syntax\s*=(?!\s*docker\/dockerfile\b))/im.test(dockerfile)) return paths;
  // Docker drops comments and empty lines inside an instruction that continues on the next line.
  const instructions = dockerfile
    .split("\n")
    .filter((line) => !/^\s*(#|$)/.test(line))
    .join("\n")
    .replace(/\\[ \t\r]*\n/g, " ")
    .split("\n");
  const scopes = instructions.flatMap(scopesOf);
  if (!scopes.length) return [];
  return paths.filter(
    (path) => path === ".dockerignore" || scopes.some((scope) => scope === EVERYTHING || path === scope || path.startsWith(`${scope}/`)),
  );
};

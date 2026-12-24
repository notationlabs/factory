/**
 * Compiles each package to JavaScript with type declarations, in its `dist/`.
 * A published package has `dist/` in place of its source, and its
 * `publishConfig` points `exports` and `bin` there. In this repo, the packages
 * import each other's source, so only a release needs this build.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import ts from "typescript";

const root = resolve(import.meta.dirname, "..");
const packagesDir = join(root, "packages");
const packages = readdirSync(packagesDir).filter((dir) => existsSync(join(packagesDir, dir, "package.json")));

const isTest = (file: string) => file.endsWith(".test.ts") || file.includes("/test/");

/** The path in `packages/` of a file's compiled copy, such as `github/dist/lib/app.js` for `github/lib/app.js`. */
const compiled = (file: string) => {
  const [dir, ...rest] = relative(packagesDir, file).split(sep);
  return join(packagesDir, dir!, "dist", ...rest);
};

/** An `exports` or `bin` entry as it's published: `./index.ts` becomes `./dist/index.js`. */
const publishedPath = (path: string) => path.replace(/^\.\//, "./dist/").replace(/\.ts$/, ".js");

type Entry = string | Record<string, string>;

const publishedExport = (entry: Entry) => {
  const { default: main, ...conditions } = typeof entry === "string" ? { default: entry } : entry;
  return {
    ...Object.fromEntries(Object.entries(conditions).map(([name, path]) => [name, publishedPath(path)])),
    types: publishedPath(main!).replace(/\.js$/, ".d.ts"),
    default: publishedPath(main!),
  };
};

for (const dir of packages) {
  const manifest = JSON.parse(readFileSync(join(packagesDir, dir, "package.json"), "utf8"));
  const expected = {
    ...(manifest.exports && {
      exports: Object.fromEntries(Object.entries<Entry>(manifest.exports).map(([name, entry]) => [name, publishedExport(entry)])),
    }),
    ...(manifest.bin && {
      bin: Object.fromEntries(Object.entries<string>(manifest.bin).map(([name, path]) => [name, publishedPath(path)])),
    }),
  };
  const { access: _, ...actual } = manifest.publishConfig;
  if (!isDeepStrictEqual(actual, expected)) {
    throw new Error(`packages/${dir}/package.json's publishConfig must have:\n${JSON.stringify(expected, null, 2)}`);
  }
}

const configFile = join(root, "tsconfig.json");
const { options, fileNames } = ts.parseJsonConfigFileContent(ts.readConfigFile(configFile, ts.sys.readFile).config, ts.sys, root);
const program = ts.createProgram(
  fileNames.filter((file) => file.startsWith(packagesDir + sep) && !isTest(file)),
  {
    ...options,
    noEmit: false,
    noEmitOnError: true,
    declaration: true,
    rewriteRelativeImportExtensions: true,
    rootDir: packagesDir,
    outDir: packagesDir,
  },
);

/**
 * TypeScript changes `.ts` to `.js` in a module's imports, but not in the
 * paths of files that the module reads, or in the imports of a declaration.
 */
const jsPaths = (file: string, text: string) =>
  file.endsWith(".d.ts")
    ? text.replace(/((?:from |import\()"\.[^"]*)\.ts"/g, '$1.js"')
    : text.replace(/(new URL\(["`]\.[^"`]*)\.ts(["`], import\.meta\.url\))/g, "$1.js$2");

for (const dir of packages) rmSync(join(packagesDir, dir, "dist"), { recursive: true, force: true });

const { diagnostics } = program.emit(undefined, (file, text) => {
  const to = compiled(file);
  mkdirSync(dirname(to), { recursive: true });
  writeFileSync(to, jsPaths(file, text));
});
const errors = [...ts.getPreEmitDiagnostics(program), ...diagnostics];
if (errors.length) {
  const host = { getCanonicalFileName: (f: string) => f, getCurrentDirectory: () => root, getNewLine: () => "\n" };
  throw new Error(`The packages don't compile:\n${ts.formatDiagnostics(errors, host)}`);
}

// The files that the modules read at run time, such as setup scripts and the
// default Dockerfile. Git lists them, so that local files don't get published.
const tracked = execFileSync("git", ["ls-files", "-z", "packages/*/*/*"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
for (const file of tracked) {
  if (extname(file) !== ".ts" && !isTest(file)) cpSync(join(root, file), compiled(join(root, file)));
}
console.log(`Compiled ${packages.length} packages.`);

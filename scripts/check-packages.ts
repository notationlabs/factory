/**
 * Checks the packages as npm would serve them, after `build-packages.ts`:
 * 1. Packs each package, and unpacks it into a directory outside this repo.
 * 2. Loads the example hub there with Node, and bundles its Workers.
 * 3. Runs the CLI.
 * 4. Checks the types of the example hub and outpost against the packages' declarations.
 */
import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import ts from "typescript";

const exec = promisify(execFile);
const root = resolve(import.meta.dirname, "..");
const dir = realpathSync(mkdtempSync(join(tmpdir(), "factory-packages-")));
const modules = join(dir, "node_modules");

/** Links the installed dependency `name` of the workspace package at `from`, unless it's one of this repo's packages. */
const link = (name: string, from: string, into: string) => {
  if (name.startsWith("@notation/factory")) return;
  const to = join(into, name);
  if (existsSync(to)) return;
  mkdirSync(dirname(to), { recursive: true });
  symlinkSync(realpathSync(join(from, "node_modules", name)), to);
};

const HUB_PROBE = `
import { collectResourceGraph } from "@notation/resource";
import "@notation/factory/router";
import "@notation/factory/deployer";
import "@notation/factory-github/router";

const { resources } = await collectResourceGraph(() => import("./hub/factory.infra.ts"));
let bundles = 0;
for (const resource of resources) {
  if (!resource.type.includes("bundle")) continue;
  await resource.getParams();
  bundles++;
}
console.log(JSON.stringify({ resources: resources.length, bundles }));
`;

try {
  await Promise.all(
    readdirSync(join(root, "packages")).map(async (name) => {
      const source = join(root, "packages", name);
      if (!existsSync(join(source, "package.json"))) return;
      const { stdout } = await exec("pnpm", ["pack", "--json", "--pack-destination", dir], { cwd: source });
      const { filename } = JSON.parse(stdout.slice(stdout.indexOf("{"))) as { filename: string };
      const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
      const target = join(modules, manifest.name);
      mkdirSync(target, { recursive: true });
      await exec("tar", ["-xzf", resolve(dir, filename), "-C", target, "--strip-components=1"]);
      for (const dependency of Object.keys(manifest.dependencies ?? {})) link(dependency, source, join(target, "node_modules"));
    }),
  );

  const hub = join(root, "examples", "hub");
  cpSync(join(hub, "factory.infra.ts"), join(dir, "hub", "factory.infra.ts"));
  cpSync(join(root, "examples", "outpost-1", ".factory", "infra.ts"), join(dir, "outpost", "infra.ts"));
  for (const name of Object.keys(JSON.parse(readFileSync(join(hub, "package.json"), "utf8")).dependencies)) link(name, hub, modules);
  link("@notation/resource", join(root, "packages", "factory"), modules);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(join(dir, "probe.ts"), HUB_PROBE);

  const cli = join(modules, "@notation", "factory-cli");
  const { bin } = JSON.parse(readFileSync(join(cli, "package.json"), "utf8")) as { bin: { factory: string } };
  const [probe, help] = await Promise.all([
    exec(process.execPath, ["probe.ts"], { cwd: dir, env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: "account" } }),
    exec(process.execPath, [join(cli, bin.factory), "--help"], { cwd: dir }),
  ]);
  if (!help.stdout.startsWith("Usage:")) throw new Error(`factory --help printed:\n${help.stdout}`);
  const { resources, bundles } = JSON.parse(probe.stdout.trim().split("\n").at(-1)!) as { resources: number; bundles: number };
  if (!bundles) throw new Error("The example hub bundled no Workers.");

  // Without `skipLibCheck`, this reads every declaration, so only the packages' own errors count.
  const program = ts.createProgram([join(dir, "hub", "factory.infra.ts"), join(dir, "outpost", "infra.ts"), join(dir, "probe.ts")], {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    allowImportingTsExtensions: true,
    strict: true,
    noEmit: true,
    typeRoots: [join(root, "node_modules", "@types")],
    types: ["node"],
  });
  const own = (file?: string) => !!file?.startsWith(dir) && (!file.startsWith(modules) || file.includes("/@notation/factory"));
  const errors = ts.getPreEmitDiagnostics(program).filter((d) => own(d.file?.fileName));
  if (errors.length) {
    const host = { getCanonicalFileName: (f: string) => f, getCurrentDirectory: () => dir, getNewLine: () => "\n" };
    throw new Error(`The packages' declarations have errors:\n${ts.formatDiagnostics(errors, host)}`);
  }
  console.log(`The packed packages load in Node: the example hub has ${resources} resources and ${bundles} bundles.`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

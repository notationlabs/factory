import { isBuiltin, registerHooks } from "node:module";
import { parentPort, workerData } from "node:worker_threads";
import type { Program } from "@notation/factory/deployer";

// Runs one deployer program, whose modules are in memory, and posts its
// result. Each program has a worker thread of its own, since the SDK allows
// only one copy of itself in a realm.

const { main, modules, input } = workerData as Program;
const ROOT = "program:///";
const names = new Map(Object.keys(modules).map((name) => [`${ROOT}${name}`, name]));

registerHooks({
  resolve(specifier, context, next) {
    const inside = context.parentURL?.startsWith(ROOT);
    if ((!inside && !specifier.startsWith(ROOT)) || isBuiltin(specifier)) return next(specifier, context);
    // As in Cloudflare's Worker Loader, every name is relative to the module that imports it, and a package's is too.
    const url = new URL(specifier, inside ? context.parentURL : undefined).href;
    if (!names.has(url)) throw new Error(`The program has no module ${specifier}.`);
    return { url, format: "module", shortCircuit: true };
  },
  load(url, context, next) {
    const name = names.get(url);
    return name === undefined ? next(url, context) : { format: "module", source: modules[name]!, shortCircuit: true };
  },
});

const program = (await import(`${ROOT}${main}`)) as { default(input: unknown): unknown };
parentPort!.postMessage(JSON.stringify((await program.default(input)) ?? null));

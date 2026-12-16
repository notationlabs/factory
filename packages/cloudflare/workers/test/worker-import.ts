import { registerHooks } from "node:module";

const base = "constructor(ctx, env) { this.ctx = ctx; this.env = env; }";
const stubs = new Map([
  ["cloudflare:workers", `export class DurableObject { ${base} } export class WorkerEntrypoint { ${base} }`],
  ["@cloudflare/containers", `export class Container { ${base} } export class ContainerProxy {}`],
  ["factory:dockerfile", "export default ''"],
  ["factory:runner-modules", "export default {}"],
]);

// Node cannot load workerd's base classes or the Dockerfile module that Factory bundles for Workers.
export async function importWorker<T>(load: () => Promise<T>) {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const code = stubs.get(specifier);
      if (!code) return next(specifier, context);
      return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(code)}` };
    },
  });
  try {
    return await load();
  } finally {
    hooks.deregister();
  }
}

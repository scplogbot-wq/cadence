import { registerHooks } from "node:module";

let registered = false;

// Resolve Vercel Edge's extensionless relative TypeScript imports (e.g. "../_shared/edge")
// seamlessly when running Edge cores under Node's native TypeScript runner.
export function registerEdgeTsHooks() {
  if (registered) return;
  registered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL || "";
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z0-9]+$/i.test(specifier) &&
        (parent.includes("/website/api/") || parent.includes("/sync-server/"))
      ) {
        return nextResolve(`${specifier}.ts`, context);
      }
      return nextResolve(specifier, context);
    },
  });
}

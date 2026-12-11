import { registerHooks } from 'node:module';

/**
 * Lets Node tests render components that import CSS modules. Each class name
 * resolves to itself, which is all server markup needs. Import this module,
 * then `await import()` the component: static imports load before it runs.
 */
registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith('.css')) return nextLoad(url, context);
    return {
      format: 'module',
      shortCircuit: true,
      source: 'export default new Proxy({}, { get: (_target, name) => (typeof name === "string" ? name : undefined) });',
    };
  },
});

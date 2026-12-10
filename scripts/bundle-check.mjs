// Offline build check: bundles the backend functions and the UI Kit panel with the Forge
// CLI's own bundler (the same webpack setup `forge deploy` uses), without a Forge login.
// Proves every import resolves and the JSX compiles. Does not upload anything.
import { createRequire } from 'node:module';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const cliRequire = createRequire(require.resolve('@forge/cli/package.json'));
const bundler = await import(cliRequire.resolve('@forge/bundler'));
const yaml = cliRequire('yaml');

const manifest = yaml.parse(readFileSync('manifest.yml', 'utf8'));
const quiet = () => {};
const logger = { info: quiet, debug: quiet, trace: quiet, warn: console.warn, error: console.error };
const wrapper = { script: '', source: 'offline-check', version: 'offline-check' };
const wrapperProvider = { getNodeRuntimeWrapper: async () => wrapper, getNodeRuntimeLoader: async () => wrapper };
const configReader = { readConfig: async () => manifest };

const sizeOf = (dir) =>
  readdirSync(dir).reduce((n, f) => {
    const p = join(dir, f);
    const st = statSync(p);
    return n + (st.isDirectory() ? sizeOf(p) : st.size);
  }, 0);

const handlers = manifest.modules.function.map((f) => ({ module: f.handler.split('.')[0] }));
const backend = await bundler
  .getNodeBundler(logger, wrapperProvider, configReader)
  .bundle({ appDirectory: resolve('.'), entryPoints: bundler.getEntryPoints(handlers) });
console.log(`backend bundle ok: ${[...new Set(handlers.map((h) => h.module))].join(', ')} (${Math.round(sizeOf(backend.outputDir) / 1024)} KiB)`);

const resources = manifest.resources.map((r) => ({ key: r.key, path: resolve(r.path) }));
const ui = await new bundler.NativeUIBundler(logger).bundleResources(resources);
for (const r of ui.nativeUiBundlesDetails) console.log(`ui bundle ok: ${r.key} (${Math.round(sizeOf(r.path) / 1024)} KiB)`);

// Every handler named in the manifest must be an exported function.
for (const f of manifest.modules.function) {
  const [mod, name] = f.handler.split('.');
  const src = readFileSync(`src/${mod}.js`, 'utf8');
  if (!new RegExp(`export (async function|const) ${name}\\b`).test(src)) {
    console.error(`manifest handler ${f.handler} is not exported from src/${mod}.js`);
    process.exit(1);
  }
}
console.log(`manifest: ${Buffer.byteLength(readFileSync('manifest.yml'))} bytes, ${manifest.modules.function.length} handlers exported`);

// Offline build check: bundles the backend functions and the UI Kit panel with the Forge
// CLI's own bundler (the same webpack setup `forge deploy` uses), without a Forge login.
// Proves every import resolves and the JSX compiles, and that every icon the manifest names
// is a file in a declared resource. Does not upload anything.
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkIcons, splitResources } from './manifest-resources.mjs';

const require = createRequire(import.meta.url);
const cliRequire = createRequire(require.resolve('@forge/cli/package.json'));
const bundler = await import(cliRequire.resolve('@forge/bundler'));
const yaml = cliRequire('yaml');

const manifest = yaml.parse(readFileSync('manifest.yml', 'utf8'));
const fail = (message) => {
  console.error(message);
  process.exit(1);
};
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

// A resource is a UI Kit screen (one source file, bundled here) or a folder of static files
// (icons). A folder is not bundled: the CLI uploads it as it is. The two decisions, which
// resources are static and which icon references resolve, are in manifest-resources.mjs.
for (const r of manifest.resources) {
  if (!existsSync(r.path)) fail(`manifest resource ${r.key}: ${r.path} does not exist`);
}
const isDirectory = (path) => existsSync(path) && statSync(path).isDirectory();
const isFile = (path) => existsSync(path) && statSync(path).isFile();
const { ui: uiResources, statics } = splitResources(manifest, isDirectory);
if (uiResources.length === 0) fail('manifest has no UI resource to bundle');
const ui = await new bundler.NativeUIBundler(logger).bundleResources(uiResources.map((r) => ({ key: r.key, path: resolve(r.path) })));
if (ui.nativeUiBundlesDetails.length !== uiResources.length) fail(`${uiResources.length} UI resource(s) in the manifest, ${ui.nativeUiBundlesDetails.length} bundled`);
for (const r of ui.nativeUiBundlesDetails) console.log(`ui bundle ok: ${r.key} (${Math.round(sizeOf(r.path) / 1024)} KiB)`);

// Every `icon: resource:<key>;<file>` must name a declared static resource and a file in it.
// The number printed is the number of references that were checked.
const icons = checkIcons(manifest, isDirectory, isFile);
for (const { where, icon, problem } of icons) {
  if (problem !== null) fail(`manifest icon ${icon} (${where}) does not resolve: ${problem}`);
}
console.log(`static resources ok: ${statics.map((r) => r.key).join(', ') || 'none'}; ${icons.length} icon reference(s) checked, all resolve`);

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

// The two decisions scripts/bundle-check.mjs makes about the manifest's resources: which are
// static folders (not bundled) and which icon references resolve. Tested here without the
// bundler, on made-up manifests and on the real one.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';

import { checkIcons, iconProblem, iconReferences, splitResources } from '../scripts/manifest-resources.mjs';

const cliRequire = createRequire(createRequire(import.meta.url).resolve('@forge/cli/package.json'));
const realManifest = cliRequire('yaml').parse(readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8'));
const onDisk = (path) => new URL(`../${path}`, import.meta.url);
const realDirectory = (path) => existsSync(onDisk(path)) && statSync(onDisk(path)).isDirectory();
const realFile = (path) => existsSync(onDisk(path)) && statSync(onDisk(path)).isFile();

const dirs = (...paths) => (path) => paths.includes(path);
const files = (...paths) => (path) => paths.includes(path);
const SCREEN = { key: 'panel-ui', path: 'src/frontend/index.jsx' };
const FOLDER = { key: 'brand-assets', path: 'assets' };
const made = (icons, resources = [SCREEN, FOLDER]) => ({
  resources,
  modules: { 'jira:issuePanel': icons.map((icon, i) => ({ key: `panel-${i}`, icon })), function: [{ key: 'fn', handler: 'a.b' }] },
});

describe('which resources are static', () => {
  test('a folder is static and a source file is a screen', () => {
    const { ui, statics } = splitResources({ resources: [SCREEN, FOLDER] }, dirs('assets'));
    assert.deepEqual(ui, [SCREEN]);
    assert.deepEqual(statics, [FOLDER]);
  });

  test('a path that names a source file is never static, even if the file system calls it a folder', () => {
    const everythingIsAFolder = () => true;
    for (const path of ['src/frontend/index.jsx', 'src/a.js', 'src/a.tsx', 'src/a.ts']) {
      const resource = { key: 'screen', path };
      const { ui, statics } = splitResources({ resources: [resource, FOLDER] }, everythingIsAFolder);
      assert.deepEqual(ui, [resource], path);
      assert.deepEqual(statics, [FOLDER], path);
    }
  });

  test('a path that is not a folder is not static: it goes to the bundler, which refuses what it cannot build', () => {
    const { ui, statics } = splitResources({ resources: [SCREEN, FOLDER] }, () => false);
    assert.deepEqual(ui, [SCREEN, FOLDER]);
    assert.deepEqual(statics, []);
    assert.deepEqual(splitResources({ resources: [FOLDER] }, () => undefined).statics, []);
  });

  test('no resources: nothing to bundle and nothing static', () => {
    assert.deepEqual(splitResources({}, () => true), { ui: [], statics: [] });
  });
});

describe('which icon references resolve', () => {
  const problem = (icon, isFile = files('assets/janus.svg')) => iconProblem(icon, [FOLDER], isFile);

  test('a file in a declared static resource resolves', () => {
    assert.equal(problem('resource:brand-assets;janus.svg'), null);
    assert.equal(problem('resource:brand-assets;icons/janus.svg', files('assets/icons/janus.svg')), null);
  });

  test('a resource that is not declared fails', () => {
    assert.equal(problem('resource:other;janus.svg'), '"other" is not a declared static resource');
  });

  test('a screen is not a static resource: an icon cannot be taken from it', () => {
    const [found] = checkIcons(made(['resource:panel-ui;janus.svg']), dirs('assets'), () => true);
    assert.equal(found.problem, '"panel-ui" is not a declared static resource');
  });

  test('a file that is missing fails, and so does a folder where a file should be', () => {
    assert.equal(problem('resource:brand-assets;missing.svg'), 'assets/missing.svg is not a file');
    assert.equal(problem('resource:brand-assets;icons', () => false), 'assets/icons is not a file');
  });

  test('a path with .. fails, even when the file it reaches exists', () => {
    const everything = () => true;
    assert.equal(problem('resource:brand-assets;../manifest.yml', everything), 'the file path leaves the resource folder');
    assert.equal(problem('resource:brand-assets;icons/../../manifest.yml', everything), 'the file path leaves the resource folder');
    assert.equal(problem('resource:brand-assets;icons\\..\\..\\manifest.yml', everything), 'the file path leaves the resource folder');
  });

  test('an absolute path fails, even when the file exists', () => {
    const everything = () => true;
    assert.equal(problem('resource:brand-assets;/etc/hosts', everything), 'the file path is absolute');
    assert.equal(problem('resource:brand-assets;C:\\icons\\janus.svg', everything), 'the file path is absolute');
  });

  test('an extra ; part fails, and so does a missing key or file', () => {
    const form = 'it is not in the form resource:<resource key>;<file>';
    const everything = () => true;
    assert.equal(problem('resource:brand-assets;janus.svg;extra', everything), form);
    assert.equal(problem('resource:brand-assets', everything), form);
    assert.equal(problem('resource:brand-assets;', everything), form);
    assert.equal(problem('resource:;janus.svg', everything), form);
  });

  test('every resource icon in every module is checked, each with where it is and its own answer', () => {
    const manifest = made(['resource:brand-assets;janus.svg', 'resource:other;janus.svg', 'resource:brand-assets;missing.svg']);
    assert.deepEqual(checkIcons(manifest, dirs('assets'), files('assets/janus.svg')), [
      { where: 'jira:issuePanel panel-0', icon: 'resource:brand-assets;janus.svg', problem: null },
      { where: 'jira:issuePanel panel-1', icon: 'resource:other;janus.svg', problem: '"other" is not a declared static resource' },
      { where: 'jira:issuePanel panel-2', icon: 'resource:brand-assets;missing.svg', problem: 'assets/missing.svg is not a file' },
    ]);
  });

  test('a module with no icon, or an icon that is a web address, is not a resource reference', () => {
    const manifest = made(['https://example.com/icon.svg', undefined, 'resource:brand-assets;janus.svg']);
    assert.deepEqual(iconReferences(manifest), [{ where: 'jira:issuePanel panel-2', icon: 'resource:brand-assets;janus.svg' }]);
    assert.deepEqual(iconReferences({}), []);
  });
});

describe('the real manifest', () => {
  test('three UI resources to bundle and one static resource', () => {
    const { ui, statics } = splitResources(realManifest, realDirectory);
    assert.deepEqual(ui.map((r) => r.key), ['panel-ui', 'admin-ui', 'board-ui']);
    assert.deepEqual(statics.map((r) => r.key), ['brand-assets']);
  });

  test('four icon references, and each names a file that exists', () => {
    const icons = checkIcons(realManifest, realDirectory, realFile);
    assert.deepEqual(icons.map((i) => i.where).sort(), ['jira:adminPage janus-admin', 'jira:issuePanel janus-panel', 'jira:projectPage janus-board', 'rovo:agent janus-agent']);
    for (const i of icons) assert.equal(i.problem, null, `${i.where}: ${i.problem}`);
  });

  test('the same manifest with the icon file gone fails on all four', () => {
    const icons = checkIcons(realManifest, realDirectory, () => false);
    assert.equal(icons.length, 4);
    for (const i of icons) assert.equal(i.problem, 'assets/janus.svg is not a file', i.where);
  });

  test('bundle-check.mjs takes both decisions from this module and refuses to pass with nothing to bundle', () => {
    const script = readFileSync(new URL('../scripts/bundle-check.mjs', import.meta.url), 'utf8');
    assert.match(script, /import \{ checkIcons, splitResources \} from '\.\/manifest-resources\.mjs';/);
    assert.match(script, /const \{ ui: uiResources, statics \} = splitResources\(manifest, isDirectory\);/);
    assert.match(script, /if \(uiResources\.length === 0\) fail\('manifest has no UI resource to bundle'\);/);
    assert.match(script, /bundleResources\(uiResources\.map\(/);
    assert.match(script, /const icons = checkIcons\(manifest, isDirectory, isFile\);\s+for \(const \{ where, icon, problem \} of icons\) \{\s+if \(problem !== null\) fail\(/);
    assert.match(script, /\$\{icons\.length\} icon reference\(s\) checked/);
  });
});

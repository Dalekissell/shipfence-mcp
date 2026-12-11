// The UI cannot be rendered offline (UI Kit needs the Forge bridge), so these tests pin what
// can be checked from the source: every component a screen imports is one this version of
// @forge/react really exports, and the screens keep the properties the rules depend on.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const SCREENS = ['src/frontend/index.jsx', 'src/frontend/admin.jsx'];

// The package's main file is out/index.js. It is located, not loaded: loading needs the bridge.
const forgeReactOut = dirname(createRequire(import.meta.url).resolve('@forge/react'));
const exported = new Set(
  ['index.js', 'components/index.js', 'components/ui-kit-components.js']
    .flatMap((file) => [...readFileSync(join(forgeReactOut, file), 'utf8').matchAll(/exports\.([A-Za-z]+) = /g)])
    .map((m) => m[1]),
);
const importedFrom = (source) => {
  const m = /import ForgeReconciler, \{([^}]+)\} from '@forge\/react';/.exec(source);
  assert.ok(m, 'the screen imports from @forge/react');
  return m[1].split(',').map((s) => s.trim()).filter(Boolean);
};

describe('UI Kit components', () => {
  test('the installed @forge/react exports the usual components and not the three that are only typed', () => {
    for (const name of ['Stack', 'Tabs', 'Modal', 'DatePicker', 'xcss']) assert.ok(exported.has(name), name);
    for (const name of ['Banner', 'Grid', 'Skeleton']) assert.ok(!exported.has(name), name);
  });
  for (const screen of SCREENS) {
    test(`${screen} imports only components that exist, and uses each one`, () => {
      const source = read(screen);
      const names = importedFrom(source);
      assert.ok(names.length > 5);
      for (const name of names) {
        assert.ok(exported.has(name), `${name} is not exported by @forge/react`);
        const uses = source.split(new RegExp(`\\b${name}\\b`)).length - 1;
        assert.ok(uses >= 2, `${name} is imported but not used`);
      }
    });
  }
});

describe('issue panel', () => {
  const panel = read('src/frontend/index.jsx');
  test('whether an override can be recorded is read from the engine result, with no rule codes in the panel', () => {
    assert.match(panel, /gate\.canOverride === true && <OverrideForm/);
    for (const code of ['SOURCE_UNAVAILABLE', 'POLICY_INVALID', 'FREEZE_ACTIVE', 'UNFINISHED_WORK']) assert.ok(!panel.includes(code), code);
    assert.ok(!panel.includes('allowOverrides'));
  });
  test('the two new rules have display names', () => {
    assert.match(panel, /CHANGE_FREEZE: 'No change freeze'/);
    assert.match(panel, /RELEASE_SCOPE_COMPLETE: 'Release scope complete'/);
  });
});

describe('admin page', () => {
  const admin = read('src/frontend/admin.jsx');
  test('three tabs: Policy, Change freezes, Change history', () => {
    assert.deepEqual([...admin.matchAll(/<Tab>([^<]+)<\/Tab>/g)].map((m) => m[1]), ['Policy', 'Change freezes', 'Change history']);
    assert.equal(admin.split('<TabPanel>').length - 1, 3);
  });
  test('freeze times are entered and shown as UTC, and the page says so', () => {
    assert.match(admin, /All times are UTC\./);
    for (const text of ['Starts (UTC)', 'Ends (UTC)', 'Start time, UTC', 'End time, UTC']) assert.ok(admin.includes(text), text);
    // A window is built from the typed date and time with a Z, never from the viewer's zone.
    assert.match(admin, /`\$\{day\}T\$\{time\}:00\.000Z`/);
    assert.ok(!/toLocale|getTimezoneOffset|getHours\(|setHours\(/.test(admin));
  });
  test('destructive actions confirm first', () => {
    assert.match(admin, /title="Reset to defaults\?"/);
    assert.match(admin, /onClick=\{\(\) => setConfirmReset\(true\)\}/);
    assert.match(admin, /title=\{`Delete \$\{deleting\.name\}\?`\}/);
  });
  test('presets fill the form through the pure helpers, and nothing is saved by choosing one', () => {
    assert.match(admin, /import \{ applyPreset, detectPreset \} from '\.\.\/policy\/presets\.js';/);
    const onPreset = /const onPreset = \(name\) => \{[\s\S]*?\n {2}\};/.exec(admin)[0];
    assert.ok(!onPreset.includes('call('));
    assert.match(admin, /Nothing changes until you save\./);
  });
  test('every policy setting has a field or its own tab, so a save never drops one', async () => {
    const { DEFAULT_POLICY } = await import('../src/policy/defaults.js');
    const fields = [...admin.matchAll(/\bkey: '([A-Za-z0-9]+)',\s+type: '/g)].map((m) => m[1]);
    assert.deepEqual([...new Set(fields), 'freezeWindows'].sort(), Object.keys(DEFAULT_POLICY).sort());
  });
});

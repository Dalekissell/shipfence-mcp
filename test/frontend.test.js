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
  test('the unfinished-work help text matches the engine: the gated issue is not counted', () => {
    assert.match(admin, /Counts open issues that carry the release's fix version, not counting the gated issue itself\./);
    assert.ok(!admin.includes('the gated issue included'));
  });
  test('a freeze window change is sent as one operation, never as the whole list, and the page never makes an id', () => {
    assert.match(admin, /call\('saveFreezeWindows', \{ operation \}\)/);
    assert.match(admin, /\{ op: 'edit', id: draft\.id, window: read\.window \} : \{ op: 'add', window: read\.window \}/);
    assert.match(admin, /send\(\{ op: 'delete', id: deleting\.id \}/);
    assert.ok(!/saveFreezeWindows', \{ windows/.test(admin));
    // readWindow builds name, from and to only.
    assert.match(admin, /window: \{ name, from, to \} \}/);
  });
  test('Save policy does not send the freeze windows', () => {
    assert.match(admin, /Object\.entries\(form\)\.filter\(\(\[key\]\) => key !== 'freezeWindows'\)/);
    assert.match(admin, /call\('savePolicy', \{ policy: settings \}\)/);
  });
  test('the reset confirmation says it deletes every freeze window', () => {
    const body = /title="Reset to defaults\?"\s+body="([^"]+)"/.exec(admin)[1];
    assert.match(body, /every stored change freeze window is deleted/);
    assert.match(body, /only action that clears all windows/);
    assert.match(body, /The change is recorded\./);
  });
  test('the page says times end in Z and an offset is not accepted, as the validation does', () => {
    assert.match(admin, /stored as UTC instants ending in Z; a time with an\s+offset, \+00:00 included, is not accepted\./);
  });
  test('the history shows a replaced invalid value by its description, never by its content', () => {
    assert.match(admin, /c\.change === 'invalid-replaced'/);
    assert.match(admin, /an invalid stored value \(\$\{c\.was\}\) was replaced with/);
  });
  test('stored change freezes that cannot be read: an error state, one button to clear them, and a confirmation that says all are removed', () => {
    assert.match(admin, /<FreezeTab windows=\{state\.policy\.freezeWindows\} unreadable=\{windowsUnreadable\}/);
    assert.match(admin, /const windowsUnreadable = blocking\.includes\('freezeWindows'\);/);
    const state = /if \(unreadable\) \{[\s\S]*?\n {2}\}\n/.exec(admin)[0];
    assert.match(state, /<SectionMessage appearance="error" title="The stored change freezes cannot be read">/);
    assert.match(state, /Every gate on this site is blocked until this is fixed\./);
    assert.match(state, /Save policy does not change\s+the stored change freezes\./);
    assert.equal(state.split('<Button').length - 1, 1);
    assert.match(state, /onClick=\{\(\) => setClearing\(true\)\}>\s+Clear change freezes/);
    assert.match(state, /title="Clear all change freezes\?"/);
    assert.match(state, /body="All change freezes will be removed\./);
    assert.match(state, /onConfirm=\{clear\}/);
    // No table, no add, edit or delete in that state; the clear is one operation and nothing else.
    for (const absent of ['DynamicTable', 'openAdd', 'openEdit', 'setDeleting(w)']) assert.ok(!state.includes(absent), absent);
    assert.match(admin, /const clear = \(\) => send\(\{ op: 'clear-invalid' \}/);
  });
  test('the page says on every tab why gates are blocked, and how each invalid value is repaired', () => {
    const banner = /\{blocking\.length > 0 && \([\s\S]*?<\/SectionMessage>/.exec(admin)[0];
    assert.ok(admin.indexOf(banner) < admin.indexOf('<Tabs id="sf-admin-tabs">')); // above the tabs, so the Policy tab shows it too
    assert.match(banner, /title="A stored value is not valid, so gates are blocked"/);
    assert.match(banner, /The stored change freezes cannot be read\. Save policy does not change them\. Clear them on the Change freezes\s+tab, or use Reset to defaults\./);
    assert.match(banner, /The stored unfinished-work limit is not valid\./);
    assert.ok(!banner.includes('replaces the stored value with what this page shows'));
  });
  test('a field whose stored value was invalid and blocking is marked on the form', () => {
    assert.match(admin, /storedInvalid=\{blocking\.includes\(field\.key\)\}/);
    assert.match(admin, /isInvalid=\{invalid \|\| storedInvalid\}/);
    assert.match(admin, /\{storedInvalid && \(\s+<ErrorMessage>\s+The stored value for this setting was not valid, so every gate is blocked\./);
  });
  test('every policy setting has a field or its own tab, so a save never drops one', async () => {
    const { DEFAULT_POLICY } = await import('../src/policy/defaults.js');
    const fields = [...admin.matchAll(/\bkey: '([A-Za-z0-9]+)',\s+type: '/g)].map((m) => m[1]);
    assert.deepEqual([...new Set(fields), 'freezeWindows'].sort(), Object.keys(DEFAULT_POLICY).sort());
  });
});

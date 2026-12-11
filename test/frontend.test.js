// UI Kit cannot be rendered offline (it needs the Forge bridge), so these tests pin what can
// be checked from the source: every component a screen imports is one this version of
// @forge/react really exports, and the screens keep the properties the rules depend on.
// render.test.js runs the panel's own code with stand-ins for those components.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
// Every file that renders UI Kit components. gate-detail.jsx is the body the panel renders.
const SCREENS = ['src/frontend/index.jsx', 'src/frontend/gate-detail.jsx', 'src/frontend/admin.jsx', 'src/frontend/board.jsx'];
const typesDir = (pkg, ...rest) => join(dirname(createRequire(import.meta.url).resolve(`${pkg}/package.json`)), ...rest);

// The package's main file is out/index.js. It is located, not loaded: loading needs the bridge.
const forgeReactOut = dirname(createRequire(import.meta.url).resolve('@forge/react'));
const exported = new Set(
  ['index.js', 'components/index.js', 'components/ui-kit-components.js']
    .flatMap((file) => [...readFileSync(join(forgeReactOut, file), 'utf8').matchAll(/exports\.([A-Za-z]+) = /g)])
    .map((m) => m[1]),
);
const importedFrom = (source) => {
  const m = /import (?:ForgeReconciler, )?\{([^}]+)\} from '@forge\/react';/.exec(source);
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
      // The panel's entry file only lays out the body; the other two import many components.
      assert.ok(names.length > (screen.endsWith('index.jsx') ? 0 : 5));
      for (const name of names) {
        assert.ok(exported.has(name), `${name} is not exported by @forge/react`);
        const uses = source.split(new RegExp(`\\b${name}\\b`)).length - 1;
        assert.ok(uses >= 2, `${name} is imported but not used`);
      }
    });
  }
});

describe('issue panel', () => {
  const entry = read('src/frontend/index.jsx');
  const detail = read('src/frontend/gate-detail.jsx');
  const display = read('src/policy/panel.js');
  const code = (source) => source.replace(/\{\/\*[\s\S]*?\*\/\}|\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');

  test('whether an override can be recorded is read from the engine result, with no rule codes on the screen', () => {
    assert.match(detail, /canRecord && gate\.canOverride === true && action\.show && \(\s*<Button appearance="warning" onClick=\{onOpenOverride\}>\s*Record override/);
    assert.equal(detail.split('Record override').length - 1, 2, 'one button to open the form, one to submit it');
    for (const source of [entry, detail]) {
      for (const literal of ['SOURCE_UNAVAILABLE', 'POLICY_INVALID', 'FREEZE_ACTIVE', 'UNFINISHED_WORK', 'INCIDENT_CHECK_OFF', 'RELEASE_SCOPE_NOT_CHECKED', 'allowOverrides']) assert.ok(!source.includes(literal), literal);
    }
  });

  test('labels, ordering and times come from the pure display module, which is tested on its own', () => {
    assert.match(detail, /from '\.\.\/policy\/panel\.js';/);
    for (const helper of ['cardRules', 'topReason', 'countsLine', 'countdown', 'ruleName', 'verdictView', 'changeLines', 'overrideAction']) assert.match(detail, new RegExp(`\\b${helper}\\(`), helper);
    assert.match(display, /CHANGE_FREEZE: 'No change freeze'/);
    assert.match(display, /RELEASE_SCOPE_COMPLETE: 'Release scope complete'/);
  });

  test('the body is a reusable component that never talks to the app itself', () => {
    assert.match(detail, /^export function GateDetail\(\{ gate, error, errorCode, running = false, history, onRun, onRecordOverride, headingLevel = 'h2', overrideNote, receiptNote \}\)/m);
    assert.ok(!detail.includes('@forge/bridge'));
    assert.ok(!/\binvoke\(|\bcall\(/.test(code(detail)));
    assert.match(entry, /import \{ GateDetail \} from '\.\/gate-detail\.jsx';/);
    assert.match(entry, /<GateDetail\b/);
  });

  test('the countdown is display only: the timer re-words the clock and nothing else', () => {
    const timers = [...code(detail).matchAll(/setInterval\(([^;]+);/g)].map((m) => m[1]);
    assert.deepEqual(timers, ['() => setNow(Date.now()), TICK_MS)']);
    assert.match(detail, /const TICK_MS = 60 \* 1000;/);
    assert.match(detail, /return \(\) => clearInterval\(timer\);/);
    assert.ok(!/setInterval|setTimeout/.test(code(entry)));
    // No effect records anything, and the clock's own effects never start a run. One effect
    // may: once per override, when that override's time has run out (see render.test.js).
    const effects = [...code(detail).matchAll(/useEffect\(\(\) => \{([\s\S]*?)\n  \}, \[[^\]]*\]\);/g)].map((m) => m[1]);
    assert.equal(effects.length, 3);
    for (const body of effects) assert.ok(!/onRecordOverride|onSubmit/.test(body), body);
    const starters = effects.filter((body) => /onRun\(\)/.test(body));
    assert.equal(starters.length, 1);
    assert.match(starters[0], /if \(!overrideEnded \|\| !onRun \|\| endedOverride\.current === overrideEnd\) return;\s+endedOverride\.current = overrideEnd;\s+onRun\(\);/);
    assert.ok(!/setInterval/.test(starters[0]));
  });

  test('a failed run clears the old verdict instead of leaving it on screen', () => {
    assert.match(entry, /setGate\(null\);\s*setFailure\(\{ error: res\.error, code: res\.code \}\);/);
    assert.match(detail, /if \(!gate && !error\) return <LoadingSlab headingLevel=\{headingLevel\} \/>;/);
  });

  test('every state has its own words: loading, error, no permission, history empty and history failed', () => {
    for (const text of [
      'Checking',
      'Reading Jira issues, incidents and Confluence.',
      'The gate could not run',
      'title="You cannot see this gate"',
      'History could not be loaded. The verdict above is current.',
      'No recorded states yet.',
      'This is the first recorded state for this gate.',
      'No receipt: this run was not recorded. The verdict is not affected.',
      'Checking again.',
    ]) assert.ok(detail.includes(text), text);
  });

  test('existing labels are kept, and the new ones are the designed ones', () => {
    for (const text of ['Re-run gate', 'Record override', 'Fixed rules, no AI in the verdict.', 'Verdict receipt', '<Tab>Checks</Tab>', '<Tab>History</Tab>', 'Record an audited override', 'Approved by', 'Ends after', 'Override not recorded', 'Without the override:']) {
      assert.ok(detail.includes(text), text);
    }
    assert.match(entry, /title: 'Override recorded'/);
  });

  test('a receipt is called the fingerprint of the stored gate record, and nothing claims more than the code can show', async () => {
    assert.match(detail, /Fingerprint of the stored gate record/);
    // No lookup tool exists yet, so nothing says a receipt can be verified or is proof of anything.
    const OVERCLAIM = /proof|cryptographic|verifiable/i;
    for (const path of [...SCREENS, 'src/policy/panel.js', 'src/policy/audit.js', 'README.md']) {
      assert.ok(!OVERCLAIM.test(read(path)), path);
      assert.ok(!/\bsigned\b/i.test(read(path)), path);
    }
    const { overrideAuditAdf } = await import('../src/policy/audit.js');
    const override = { id: 'o', target: 'SHIP-1', approver: 'Ana', reason: 'CAB approved hotfix', createdAt: '2026-12-10T12:00:00.000Z', expiresAt: '2026-12-10T16:00:00.000Z', covers: [] };
    const comment = JSON.stringify(overrideAuditAdf(override, { recordedBy: 'acc-1', gate: { rawVerdict: 'BLOCK', score: 20 }, receipt: 'ab'.repeat(32) }));
    assert.ok(!OVERCLAIM.test(comment));
    // What the README does say.
    const readme = read('README.md');
    assert.match(readme, /not a signature/);
    assert.match(readme, /does not yet have a tool that looks one up/);
  });

  test('icons, colour and space tokens, and lozenge colours are ones this version has', () => {
    const iconTypes = readFileSync(typesDir('@atlaskit/forge-react-types', 'dist/types/components/__generated__/IconProps.codegen.d.ts'), 'utf8');
    const lozengeTypes = readFileSync(typesDir('@atlaskit/forge-react-types', 'dist/types/components/__generated__/LozengeProps.codegen.d.ts'), 'utf8');
    const tokens = readFileSync(typesDir('@atlaskit/tokens', 'dist/types/artifacts/types.d.ts'), 'utf8');
    const glyphs = [...detail.matchAll(/glyph(?:: |=)["']([a-z-]+)["']/g)].map((m) => m[1]);
    assert.ok(glyphs.length >= 12);
    for (const glyph of glyphs) assert.ok(iconTypes.includes(`'${glyph}'`), `icon ${glyph}`);
    const used = [...detail.matchAll(/['"]((?:color|space|radius|border\.width)[a-z0-9.]*)['"]/g)].map((m) => m[1]);
    assert.ok(used.length >= 40);
    for (const token of new Set(used)) assert.ok(tokens.includes(`'${token}'`), `token ${token}`);
    const lozenges = [...detail.matchAll(/lozenge: '([a-z]+)'/g), ...detail.matchAll(/(?:blocked|warn|clear|overridden): '([a-z]+)'/g)].map((m) => m[1]);
    assert.ok(lozenges.length >= 9);
    for (const appearance of lozenges) assert.ok(lozengeTypes.includes(`'${appearance}'`), `lozenge ${appearance}`);
    // Deprecated in this version and removed after: the large icon size.
    assert.ok(!/<Icon[^>]*size="large"/.test(detail));
  });
});

describe('release board', () => {
  const board = read('src/frontend/board.jsx');
  const resolver = read('src/resolvers/board.js');
  const code = (source) => source.replace(/\{\/\*[\s\S]*?\*\/\}|\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');

  test('it sends nothing to the app: the project is never a payload', () => {
    assert.deepEqual([...code(board).matchAll(/\bcall\(('[^)]*)\)/g)].map((m) => m[1]), ["'listGates'"]);
    assert.equal(code(board).split('invoke(').length - 1, 1, 'one place calls the bridge');
    assert.ok(!/projectKey\s*:/.test(code(board)));
  });

  test('the resolver reads the project from the Forge context and never from the payload', () => {
    assert.match(resolver, /const projectKey = context\?\.extension\?\.project\?\.key;/);
    assert.ok(!/payload/.test(code(resolver)));
    // The permission check is made as the viewer and the gates are read as the app. The check
    // is handed to the board, which asks it first, inside its own time budget.
    assert.match(resolver, /const canBrowse = \(key\) => viewerCanBrowseProject\(api\.asUser\(\), key\);/);
    assert.match(resolver, /runGatesForReleases\(projectKey, \{ reader: api\.asApp\(\), via: VIA, canBrowse \}\)/);
    const gate = read('src/lib/gate.js');
    const board = gate.slice(gate.indexOf('export async function runGatesForReleases'));
    assert.ok(board.indexOf('canBrowse(projectKey)') > 0);
    for (const read of ['loadPolicyForRun()', 'jiraBaseUrl(reader)', 'fetchVersions(reader', 'fetchBlockers(reader']) {
      assert.ok(board.indexOf('canBrowse(projectKey)') < board.indexOf(read), read);
    }
    // Everything the board waits for goes through its budget.
    for (const read of ['canBrowse(projectKey)', 'loadPolicyForRun()', 'jiraBaseUrl(reader)', 'fetchVersions(reader', 'readIncidents(reader', 'fetchRunbooks(reader', 'fetchBlockers(reader, { projectKey }', 'fetchBlockers(reader, { projectKey, versionId', 'loadOverrides(target, now)']) {
      assert.ok(board.includes(`within(() => ${read}`) || board.includes(`within(() => Promise.resolve().then(() => ${read}`), read);
    }
  });

  test('the slab and the detail are the issue panel\'s own; the board decides no label, order or count itself', () => {
    assert.match(board, /import \{ ErrorSlab, GateDetail, SLAB, VERDICT_LOZENGE, VerdictSlab \} from '\.\/gate-detail\.jsx';/);
    assert.match(board, /from '\.\.\/policy\/board\.js';/);
    for (const helper of ['rowView', 'sortRows', 'summaryCounts', 'spotlight', 'truncationNote', 'boardOverrideNote']) assert.match(board, new RegExp(`\\b${helper}\\(`), helper);
    for (const literal of ['SOURCE_UNAVAILABLE', 'POLICY_INVALID', "'BLOCK'", "'PASS'", "'WARN'"]) assert.ok(!board.includes(literal), literal);
  });

  test('a row offers no override and no re-run of its own, and the detail is given no handlers', () => {
    const detail = /<GateDetail[^>]*\/>/.exec(board)[0];
    assert.ok(!/onRun|onRecordOverride|history=/.test(detail), detail);
    assert.match(detail, /overrideNote=\{boardOverrideNote\(row\.gate\)\}/);
    assert.ok(!board.includes('Record override'));
  });

  test('a failed load clears the rows instead of leaving old verdicts on screen', () => {
    assert.match(board, /setBoard\(null\);\s*setOpenKey\(null\);\s*setFailure\(\{ error: res\.error, code: res\.code \}\);/);
  });

  test('the only timer re-words the clock; nothing is re-run on a timer', () => {
    const timers = [...code(board).matchAll(/setInterval\(([^;]+);/g)].map((m) => m[1]);
    assert.deepEqual(timers, ['() => setNow(Date.now()), TICK_MS)']);
    assert.ok(!/setTimeout/.test(code(board)));
  });

  test('the one read the clock can start is for an override that has ended, once for each, as on the issue panel', () => {
    assert.match(board, /const reloadedFor = useRef\(''\);/);
    assert.match(board, /const ended = board \? endedOverrides\(board\.rows, now\)\.join\(' '\) : '';/);
    assert.match(board, /if \(ended === '' \|\| reloadedFor\.current === ended\) return;\s*reloadedFor\.current = ended;\s*load\(\);/);
    // Two effects call load: opening the page, and an ended override. Nothing else does on its own.
    const effects = [...code(board).matchAll(/useEffect\(\(\) => \{([\s\S]*?)\n  \}, \[[^\]]*\]\);/g)].map((m) => m[1]);
    assert.equal(effects.filter((body) => /\bload\(\)/.test(body)).length, 2);
  });

  test('times are in the text, the empty state has its heading level, and the dialog puts the verdict above the cards', () => {
    assert.ok(!board.includes('Tooltip'));
    assert.match(board, /Results are from \{relativeTime\(board\.checkedAt, now\)\} \(\{utcTime\(board\.checkedAt\)\}\)\./);
    assert.match(board, /header="No unreleased versions"\s+headingLevel=\{2\}/);
    assert.match(board, /<GateDetail gate=\{row\.gate\} error=\{row\.gate \? null : row\.error\} headingLevel="h2"/);
    assert.match(board, /<VerdictSlab gate=\{row\.gate\} now=\{now\} headingLevel="h3" \/>/);
    assert.match(board, /Overrides are recorded on an issue, in its ShipFence panel\./);
  });

  test('every state has its own words, and the icons, colours and lozenges are ones this version has', () => {
    for (const text of ['Release gates', 'Re-run all gates', 'View checks', 'No unreleased versions', 'Not every version is shown', 'You cannot see release gates here', 'Versions could not be loaded', 'Try again', 'Checking every unreleased version.', 'Open version in Jira']) {
      assert.ok(board.includes(text), text);
    }
    const iconTypes = readFileSync(typesDir('@atlaskit/forge-react-types', 'dist/types/components/__generated__/IconProps.codegen.d.ts'), 'utf8');
    const tokens = readFileSync(typesDir('@atlaskit/tokens', 'dist/types/artifacts/types.d.ts'), 'utf8');
    const badgeTypes = readFileSync(typesDir('@atlaskit/forge-react-types', 'dist/types/components/__generated__/BadgeProps.codegen.d.ts'), 'utf8');
    for (const [, glyph] of board.matchAll(/glyph(?:: |=)["']([a-z-]+)["']/g)) assert.ok(iconTypes.includes(`'${glyph}'`), `icon ${glyph}`);
    const used = [...board.matchAll(/['"]((?:color|space)[a-z0-9.]*)['"]/g)].map((m) => m[1]);
    assert.ok(used.length >= 10);
    for (const token of new Set(used)) assert.ok(tokens.includes(`'${token}'`), `token ${token}`);
    for (const appearance of ['removed', 'default']) assert.ok(badgeTypes.includes(`'${appearance}'`), appearance);
    assert.ok(!/xcss/.test(board), 'the board adds no styles of its own');
  });

  test('receipts are called fingerprints of a stored record, never anything stronger', () => {
    for (const path of ['src/frontend/board.jsx', 'src/policy/board.js', 'src/policy/health.js']) {
      assert.ok(!/verifiable|cryptographic|\bproof\b|\bsigned\b/i.test(read(path)), path);
    }
  });
});

describe('admin page', () => {
  const admin = read('src/frontend/admin.jsx');
  test('the setup check is the first section, above the blocked-policy notice and the tabs, and runs through its own resolver call', () => {
    const page = admin.slice(admin.lastIndexOf('return ('));
    assert.ok(page.indexOf('<SetupCheck />') > 0);
    assert.ok(page.indexOf('<SetupCheck />') < page.indexOf('{blocking.length > 0 && ('));
    assert.ok(page.indexOf('<SetupCheck />') < page.indexOf('<Tabs id="sf-admin-tabs">'));
    assert.match(admin, /call\('healthCheck'\)/);
    assert.match(admin, /Run setup check again/);
    // The rows arrive worded from the app: the page holds no probe logic and no fix text.
    assert.ok(!admin.includes("from '../policy/health.js'"));
    assert.match(admin, /const look = HEALTH_LOOK\[row\.status\] \|\| HEALTH_LOOK\.fail;/);
  });
  test('the setup check drops an answer that arrives after it has left the page, and shows its time in the text', () => {
    const section = admin.slice(admin.indexOf('function SetupCheck()'), admin.indexOf('function Field('));
    assert.match(section, /const onPage = useRef\(true\);/);
    assert.match(section, /const res = await call\('healthCheck'\);\s*if \(!onPage\.current\) return;/);
    assert.match(section, /return \(\) => \{\s*onPage\.current = false;\s*\};/);
    assert.match(section, /Checked \{ago\(check\.checkedAt\)\} \(\{utc\(check\.checkedAt\)\}\)\./);
  });
  test('the form is set before the state, so the page never renders a state without its form', () => {
    assert.match(admin, /setForm\(toForm\(res\.data\.policy\)\);\s*setState\(res\.data\);/);
  });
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
  test('the saved policy fingerprint is shown in its short form, from the resolver', () => {
    assert.match(admin, /Fingerprint of the policy in effect: \{shortHash\(state\.policyHash\)\}/);
    // With an invalid stored value the page says what the fingerprint is of, next to the error state.
    assert.match(admin, /blocking\.length > 0 \? ' A stored value is not valid\. The fingerprint is of the policy with the default in its place\.' : ''/);
    assert.match(admin, /import \{ shortHash \} from '\.\.\/policy\/panel\.js';/);
    assert.match(read('src/resolvers/admin.js'), /policyHash: safePolicyHash\(policy\)/);
    // The page never hashes anything itself: no crypto in a UI bundle.
    for (const screen of SCREENS) assert.ok(!/node:crypto|receipt\.js/.test(read(screen)), screen);
  });
  test('the settings have their own heading, so the sections do not read as part of the preset', () => {
    const preset = admin.indexOf('Start from a preset');
    const settings = admin.search(/<Heading size="small" as="h2">\s+Settings\s+<\/Heading>/);
    const firstSection = admin.indexOf('{SECTIONS.map((section) => (');
    assert.ok(preset > 0 && preset < settings && settings < firstSection);
    // Three level-two headings on the page: the setup check, the presets and the settings.
    assert.equal(admin.split('as="h2"').length - 1, 3);
  });
  test('an empty freeze name gets its own short message; a bad one keeps the rules', () => {
    assert.match(admin, /if \(name === ''\) \{\s+errors\.name = 'Enter a name\.';\s+\} else if \(!WINDOW_NAME\.test\(name\)\) \{\s+errors\.name = `Use letters, numbers/);
  });
  test('the change history shows a switch as On or Off, not as true or false', () => {
    assert.match(admin, /if \(typeof v === 'boolean'\) return v \? 'On' : 'Off';/);
  });
  test('every policy setting has a field or its own tab, so a save never drops one', async () => {
    const { DEFAULT_POLICY } = await import('../src/policy/defaults.js');
    const fields = [...admin.matchAll(/\bkey: '([A-Za-z0-9]+)',\s+type: '/g)].map((m) => m[1]);
    assert.deepEqual([...new Set(fields), 'freezeWindows'].sort(), Object.keys(DEFAULT_POLICY).sort());
  });
});

describe('policy page first render', () => {
  const admin = read('src/frontend/admin.jsx');
  test('the form is set before the state, and the page is never drawn without a form', () => {
    // Forge renders after each state update on its own. With the state set first, the page
    // was drawn once with no form and threw on load.
    const apply = /const apply = \(res, okText\) => \{[\s\S]*?\n  \};/.exec(admin);
    assert.ok(apply, 'apply is found');
    const body = apply[0];
    assert.ok(body.indexOf('setForm(toForm(res.data.policy));') > -1);
    assert.ok(body.indexOf('setForm(toForm(res.data.policy));') < body.indexOf('setState(res.data);'), 'setForm comes first');
    assert.match(admin, /if \(!form\) return <Spinner label="Loading policy" \/>;/);
  });

  test('the no-form guard sits in the page component, after the hooks and before the form is first read', () => {
    const app = admin.slice(admin.indexOf('function App() {'));
    const guard = app.indexOf('if (!form) return <Spinner label="Loading policy" />;');
    const noState = app.indexOf('if (!state) {');
    const firstRead = app.indexOf('parsePolicyForm(form)');
    const lastHook = Math.max(app.lastIndexOf('useState('), app.lastIndexOf('useEffect('));
    for (const [name, at] of Object.entries({ guard, noState, firstRead, lastHook })) assert.ok(at > -1, `${name} is found`);
    assert.ok(lastHook < guard, 'no hook runs after an early return');
    assert.ok(noState < guard, 'the no-state message comes first');
    assert.ok(guard < firstRead, 'the guard comes before the form is read');
  });

  test('the first load, save and reset all go through apply, which sets the form first', () => {
    assert.match(admin, /call\('getPolicy'\)\.then\(\(res\) => apply\(res, null\)\);/);
    assert.match(admin, /apply\(await call\('savePolicy'/);
    assert.match(admin, /const res = await call\('resetPolicy'\);\s+setConfirmReset\(false\);\s+apply\(res, /);
    // Outside apply, the state is only set where a form already exists (after a window save).
    const app = admin.slice(admin.indexOf('function App() {'));
    const settersOfState = [...app.matchAll(/\bsetState\(/g)].length;
    assert.equal(settersOfState, 2, 'apply and onWindowsSaved are the only places that set the state');
  });
});

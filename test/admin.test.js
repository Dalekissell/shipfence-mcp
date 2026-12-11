// Policy editing: pure helpers, then the admin resolver against mocked Forge storage and Jira.
import { test, describe, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { readFileSync } from 'node:fs';
import { parsePolicyForm, parseFreezeWindows, validatePolicy, diffPolicy, describeInvalid, historyKey, sortHistory, newWindowId, applyWindowOperation } from '../src/policy/admin.js';
import { PRESETS, applyPreset } from '../src/policy/presets.js';
import { DEFAULT_POLICY, normalizePolicy } from '../src/policy/defaults.js';

const DEFAULTS = normalizePolicy({}).policy;

describe('policy form parsing and validation', () => {
  test('numbers, lists and toggles are parsed from form values', () => {
    const p = parsePolicyForm({
      maxOpenBlockers: ' 2 ',
      maxStaleDocDays: '14',
      blockerLabels: 'security-critical, pci ,, ',
      incidentProjectKeys: 'ops, sre',
      blockOnActiveP1: false,
    });
    assert.deepEqual(p, { maxOpenBlockers: 2, maxStaleDocDays: 14, blockerLabels: ['security-critical', 'pci'], incidentProjectKeys: ['OPS', 'SRE'], blockOnActiveP1: false });
  });
  test('unknown keys are dropped; text that is not a whole number is left for validation to reject', () => {
    // JSON.parse gives "__proto__" and "constructor" as real own keys, as a request payload would.
    const payload = JSON.parse('{"maxStaleDocDays":"thirty","maxOverrideHours":"1.5","maxOpenBlockers":"-1","evil":1,"__proto__":{"failClosed":false},"constructor":{"x":1}}');
    assert.ok(Object.hasOwn(payload, '__proto__'));
    const p = parsePolicyForm(payload);
    assert.deepEqual(Object.keys(p).sort(), ['maxOpenBlockers', 'maxOverrideHours', 'maxStaleDocDays']);
    assert.equal(Object.getPrototypeOf(p), Object.prototype);
    assert.equal(p.failClosed, undefined);
    assert.throws(() => validatePolicy({ ...DEFAULTS, ...p }), (e) => e.code === 'INVALID_POLICY' && e.invalid.sort().join() === 'maxOpenBlockers,maxOverrideHours,maxStaleDocDays');
  });
  test('lists must be text: numbers or objects in a list are rejected, not turned into text', () => {
    const p = parsePolicyForm({ blockerLabels: [1, 2], incidentIssueTypes: [{ a: 1 }], blockerPriorities: 7, incidentProjectKeys: [5] });
    assert.throws(() => validatePolicy({ ...DEFAULTS, ...p }), (e) => e.invalid.sort().join() === 'blockerLabels,blockerPriorities,incidentIssueTypes,incidentProjectKeys');
  });
  test('huge or out-of-range numbers are rejected, as text or as numbers', () => {
    for (const bad of ['9999999', 1e21, 101, '101']) {
      assert.throws(() => validatePolicy({ ...DEFAULTS, ...parsePolicyForm({ maxOpenBlockers: bad }) }), /maxOpenBlockers/, String(bad));
    }
    assert.throws(() => validatePolicy({ ...DEFAULTS, ...parsePolicyForm({ maxOverrideHours: '721' }) }), /maxOverrideHours/);
    assert.equal(validatePolicy({ ...DEFAULTS, ...parsePolicyForm({ maxOverrideHours: '720' }) }).maxOverrideHours, 720);
  });
  test('non-object input parses to an empty candidate', () => {
    for (const bad of [null, undefined, 'x', 3, []]) assert.deepEqual(parsePolicyForm(bad), {});
  });
  test('saving is strict: an empty blocker list or a wrong type rejects the whole save', () => {
    assert.throws(() => validatePolicy({ ...DEFAULTS, blockerLabels: [] }), /blockerLabels/);
    assert.throws(() => validatePolicy({ ...DEFAULTS, failClosed: 'no' }), /failClosed/);
    assert.throws(() => validatePolicy({ ...DEFAULTS, incidentProjectKeys: ['bad key'] }), /incidentProjectKeys/);
    assert.deepEqual(validatePolicy({ ...DEFAULTS, incidentProjectKeys: [] }).incidentProjectKeys, []);
  });
  test('a valid candidate comes back complete', () => {
    assert.deepEqual(Object.keys(validatePolicy({ maxStaleDocDays: 7 })).sort(), Object.keys(DEFAULT_POLICY).sort());
  });
});

const HOLIDAY = { id: 'holiday', name: 'Holiday freeze', from: '2026-12-20T00:00:00.000Z', to: '2027-01-02T00:00:00.000Z' };
const AUDIT = { id: 'audit', name: 'Audit freeze', from: '2027-02-01T09:00:00.000Z', to: '2027-02-05T17:00:00.000Z' };

describe('form parsing for the version 2 settings', () => {
  test('the unfinished-work limit: empty means not set, digits become a number, anything else is left to be rejected', () => {
    assert.deepEqual(parsePolicyForm({ maxUnfinishedIssues: '' }), { maxUnfinishedIssues: null });
    assert.deepEqual(parsePolicyForm({ maxUnfinishedIssues: '  ' }), { maxUnfinishedIssues: null });
    assert.deepEqual(parsePolicyForm({ maxUnfinishedIssues: null }), { maxUnfinishedIssues: null });
    assert.deepEqual(parsePolicyForm({ maxUnfinishedIssues: ' 12 ' }), { maxUnfinishedIssues: 12 });
    assert.deepEqual(parsePolicyForm({ maxUnfinishedIssues: 0 }), { maxUnfinishedIssues: 0 });
    for (const bad of ['-1', '1.5', 'none', '1001', 1001, false, []]) {
      assert.throws(() => validatePolicy({ ...DEFAULTS, ...parsePolicyForm({ maxUnfinishedIssues: bad }) }), (e) => e.code === 'INVALID_POLICY' && e.invalid.join() === 'maxUnfinishedIssues', String(bad));
    }
  });
  test('freeze windows arrive as objects: text is trimmed, nothing else is changed', () => {
    const p = parsePolicyForm({ freezeWindows: [{ id: ' holiday ', name: ' Holiday freeze ', from: ' 2026-12-20T00:00Z ', to: '2027-01-02T00:00:00.000Z' }] });
    assert.deepEqual(validatePolicy({ ...DEFAULTS, ...p }).freezeWindows, [HOLIDAY]);
    assert.deepEqual(parsePolicyForm({ freezeWindows: '' }), { freezeWindows: [] });
    assert.deepEqual(parsePolicyForm({ freezeWindows: [] }), { freezeWindows: [] });
  });
  test('a freeze window that does not parse is rejected by name, never coerced or dropped', () => {
    const cases = [
      'holiday',
      'a, b',
      { 0: HOLIDAY },
      [HOLIDAY, HOLIDAY],
      [{ ...HOLIDAY, effect: 'warn' }],
      [{ ...HOLIDAY, from: '2026-12-20' }],
      [{ ...HOLIDAY, from: HOLIDAY.to, to: HOLIDAY.from }],
      [{ ...HOLIDAY, from: '2026-12-20T00:00:00+01:00' }],
      [{ ...HOLIDAY, id: 'Holiday' }],
      [{ ...HOLIDAY, name: '<script>' }],
      [{ name: 'No id', from: HOLIDAY.from, to: HOLIDAY.to }],
      ['holiday'],
      [null],
      Array.from({ length: 21 }, (_, i) => ({ ...HOLIDAY, id: `w-${i}` })),
    ];
    for (const freezeWindows of cases) {
      assert.throws(() => validatePolicy({ ...DEFAULTS, ...parsePolicyForm({ freezeWindows }) }), (e) => e.code === 'INVALID_POLICY' && e.invalid.join() === 'freezeWindows', JSON.stringify(freezeWindows).slice(0, 80));
    }
    assert.equal(parseFreezeWindows('x'), 'x');
    assert.equal(parseFreezeWindows(''), ''); // only the policy form reads empty text as "no windows"
  });
  test('a window id is made from the name, the time and what the window says, so it is never reused', () => {
    const now = '2026-12-10T12:00:00.000Z';
    const eu = { name: 'Holiday freeze (EU)!', from: HOLIDAY.from, to: HOLIDAY.to };
    const id = newWindowId(eu, now);
    assert.match(id, /^holiday-free-[a-z0-9]{8,9}-[a-z0-9]{1,7}$/);
    assert.match(id, /^[a-z0-9-]{1,32}$/);
    // Made again later: a new id. Same name and moment but other times: a new id.
    assert.notEqual(newWindowId(eu, '2026-12-10T12:00:00.001Z'), id);
    assert.notEqual(newWindowId({ ...eu, to: '2027-01-03T00:00:00.000Z' }, now), id);
    assert.notEqual(newWindowId({ ...eu, from: '2026-12-21T00:00:00.000Z' }, now), id);
    assert.notEqual(newWindowId({ ...eu, name: 'Holiday freeze (US)!' }, now), id);
    // The same instant in another spelling is the same window.
    assert.equal(newWindowId({ ...eu, from: '2026-12-20T00:00Z' }, now), id);
    assert.equal(newWindowId(eu, now, [id]), `${id}-2`);
    assert.equal(newWindowId(eu, now, [id, `${id}-2`]), `${id}-3`);
    for (const name of ['', '!!!', undefined, 'x'.repeat(60), 'Ünïcode name', '-- --', 7]) {
      const w = { name, from: 'soon', to: null };
      assert.match(newWindowId(w, now, [newWindowId(w, now)]), /^[a-z0-9][a-z0-9-]{0,31}$/, String(name));
    }
    for (const odd of [null, undefined, 'x', []]) assert.match(newWindowId(odd, now), /^window-[a-z0-9]+-[a-z0-9]+$/);
  });
});

describe('one freeze window change at a time', () => {
  const now = '2026-12-10T12:00:00.000Z';
  const audit = { name: AUDIT.name, from: AUDIT.from, to: AUDIT.to };

  test('add: the id is made here, the text is trimmed, and the stored windows are kept', () => {
    const { windows, replaced } = applyWindowOperation([HOLIDAY], { op: 'add', window: { name: ' Audit freeze ', from: ` ${AUDIT.from} `, to: AUDIT.to } }, now);
    assert.equal(replaced, null);
    assert.equal(windows[0], HOLIDAY);
    assert.deepEqual(windows[1], { id: newWindowId(audit, now), ...audit });
    assert.equal(validatePolicy({ ...DEFAULTS, freezeWindows: windows }).freezeWindows.length, 2);
  });
  test('a window sent with an id of its own, or with any other extra field, is refused', () => {
    for (const window of [{ ...audit, id: 'holiday' }, { ...audit, id: '' }, { ...audit, effect: 'warn' }, { name: 'x', from: AUDIT.from }, 'audit', null, [audit]]) {
      for (const operation of [{ op: 'add', window }, { op: 'edit', id: 'holiday', window }]) {
        assert.throws(() => applyWindowOperation([HOLIDAY], operation, now), (e) => e.code === 'INVALID_POLICY' && e.invalid.join() === 'freezeWindows', JSON.stringify(operation));
      }
    }
  });
  test('edit: the id only says which stored window; the edited window gets a new id in the same place', () => {
    const { windows, replaced } = applyWindowOperation([HOLIDAY, AUDIT], { op: 'edit', id: 'holiday', window: { name: HOLIDAY.name, from: HOLIDAY.from, to: '2027-01-05T00:00:00.000Z' } }, now);
    assert.notEqual(windows[0].id, 'holiday');
    assert.deepEqual(replaced, { from: 'holiday', to: windows[0].id });
    assert.deepEqual({ ...windows[0], id: 'holiday' }, { ...HOLIDAY, to: '2027-01-05T00:00:00.000Z' });
    assert.equal(windows[1], AUDIT);
    const renamed = applyWindowOperation([HOLIDAY], { op: 'edit', id: 'holiday', window: { name: 'Winter freeze', from: HOLIDAY.from, to: HOLIDAY.to } }, now);
    assert.notEqual(renamed.windows[0].id, 'holiday');
  });
  test('edit with nothing changed keeps the window and its id', () => {
    const stored = [HOLIDAY];
    const out = applyWindowOperation(stored, { op: 'edit', id: 'holiday', window: { name: ' Holiday freeze ', from: '2026-12-20T00:00Z', to: HOLIDAY.to } }, now);
    assert.equal(out.windows, stored);
    assert.equal(out.replaced, null);
  });
  test('delete removes that window only', () => {
    assert.deepEqual(applyWindowOperation([HOLIDAY, AUDIT], { op: 'delete', id: 'holiday' }, now), { windows: [AUDIT], replaced: null });
  });
  test('edit or delete of an id that is not stored is refused: nothing is created under a chosen id', () => {
    for (const id of ['gone', '', undefined, null, 7, ['holiday'], { id: 'holiday' }]) {
      for (const operation of [{ op: 'delete', id }, { op: 'edit', id, window: audit }]) {
        assert.throws(() => applyWindowOperation([HOLIDAY], operation, now), (e) => e.code === 'INVALID_POLICY' && /no longer in the stored policy/.test(e.message), JSON.stringify(operation));
      }
    }
  });
  test('anything that is not one known operation is refused, a whole list included', () => {
    for (const operation of [undefined, null, 'add', [HOLIDAY], [], { windows: [] }, { op: 'replace', windows: [] }, { op: 'clear' }, { op: ['add'], window: audit }]) {
      assert.throws(() => applyWindowOperation([HOLIDAY], operation, now), (e) => e.code === 'INVALID_POLICY' && e.invalid.join() === 'freezeWindows', JSON.stringify(operation));
    }
  });
  test('a stored value that is not a list counts as no windows', () => {
    assert.equal(applyWindowOperation('none', { op: 'add', window: audit }, now).windows.length, 1);
    assert.throws(() => applyWindowOperation(undefined, { op: 'delete', id: 'holiday' }, now), /no longer in the stored policy/);
  });
});

describe('policy diff and history', () => {
  test('freeze windows are diffed one window at a time: added, changed, removed', () => {
    const moved = { ...HOLIDAY, to: '2027-01-05T00:00:00.000Z' };
    assert.deepEqual(diffPolicy(DEFAULTS, { ...DEFAULTS, freezeWindows: [HOLIDAY] }), [{ key: 'freezeWindows', change: 'added', window: HOLIDAY }]);
    assert.deepEqual(diffPolicy({ ...DEFAULTS, freezeWindows: [HOLIDAY, AUDIT] }, { ...DEFAULTS, freezeWindows: [moved] }), [
      { key: 'freezeWindows', change: 'changed', from: HOLIDAY, to: moved },
      { key: 'freezeWindows', change: 'removed', window: AUDIT },
    ]);
    // The same windows in another order is not a change.
    assert.deepEqual(diffPolicy({ ...DEFAULTS, freezeWindows: [HOLIDAY, AUDIT] }, { ...DEFAULTS, freezeWindows: [AUDIT, HOLIDAY] }), []);
  });
  test('an edit that gave a window a new id reads as one change, not a delete and an add', () => {
    const moved = { ...HOLIDAY, id: 'holiday-2', to: '2027-01-05T00:00:00.000Z' };
    const before = { ...DEFAULTS, freezeWindows: [HOLIDAY, AUDIT] };
    const after = { ...DEFAULTS, freezeWindows: [moved, AUDIT] };
    assert.deepEqual(diffPolicy(before, after, { replaced: { from: 'holiday', to: 'holiday-2' } }), [{ key: 'freezeWindows', change: 'changed', from: HOLIDAY, to: moved }]);
    assert.deepEqual(diffPolicy(before, after), [
      { key: 'freezeWindows', change: 'added', window: moved },
      { key: 'freezeWindows', change: 'removed', window: HOLIDAY },
    ]);
    // A hint that does not match the two lists is ignored.
    assert.deepEqual(diffPolicy(before, after, { replaced: { from: 'audit', to: 'holiday-2' } }).map((c) => c.change), ['added', 'removed']);
  });
  test('a replaced invalid value is always listed, described by type and never repeated', () => {
    const raw = { freezeWindows: [{ id: 'x', name: 'SECRET-NAME', from: 'soon', to: 'later' }, 'SECRET-TEXT'], maxUnfinishedIssues: 'SECRET-LIMIT', maxStaleDocDays: 0 };
    const { policy: before, invalid } = normalizePolicy(raw);
    assert.deepEqual(diffPolicy(before, DEFAULTS), []); // the old comparison saw no change at all
    const changes = diffPolicy(before, DEFAULTS, { raw, invalid });
    assert.deepEqual(changes, [
      { key: 'maxStaleDocDays', change: 'invalid-replaced', was: 'a number', to: 30 },
      { key: 'freezeWindows', change: 'invalid-replaced', was: 'a list of 2 item(s)', to: [] },
      { key: 'maxUnfinishedIssues', change: 'invalid-replaced', was: 'text', to: null },
    ]);
    assert.ok(!JSON.stringify(changes).includes('SECRET'));
    assert.deepEqual([null, undefined, [], ['a'], 'x', 3, true, { a: 1 }].map(describeInvalid), ['empty', 'empty', 'a list of 0 item(s)', 'a list of 1 item(s)', 'text', 'a number', 'true or false', 'an object']);
  });
  test('the release limit is diffed like any plain setting, null included', () => {
    assert.deepEqual(diffPolicy(DEFAULTS, { ...DEFAULTS, maxUnfinishedIssues: 0 }), [{ key: 'maxUnfinishedIssues', from: null, to: 0 }]);
    assert.deepEqual(diffPolicy({ ...DEFAULTS, maxUnfinishedIssues: 5 }, DEFAULTS), [{ key: 'maxUnfinishedIssues', from: 5, to: null }]);
  });
  test('diff lists only what changed, with before and after', () => {
    const after = { ...DEFAULTS, maxStaleDocDays: 7, blockerLabels: ['security-critical', 'pci'] };
    assert.deepEqual(diffPolicy(DEFAULTS, after), [
      { key: 'blockerLabels', from: ['security-critical'], to: ['security-critical', 'pci'] },
      { key: 'maxStaleDocDays', from: 30, to: 7 },
    ]);
    assert.deepEqual(diffPolicy(DEFAULTS, { ...DEFAULTS }), []);
  });
  test('history keys sort newest first and never collide for two saves in the same millisecond', () => {
    const older = historyKey('h:', '2026-12-10T12:00:00.000Z', 'a');
    const newer = historyKey('h:', '2026-12-10T12:00:00.001Z', 'b');
    const same = historyKey('h:', '2026-12-10T12:00:00.001Z', 'c');
    assert.ok(newer < older);
    assert.notEqual(newer, same);
    assert.match(newer, /^h:[0-9]{13}:b$/);
  });
  test('sortHistory puts the newest first whatever order storage returns', () => {
    const out = sortHistory([{ at: '2026-01-01T00:00:00.000Z' }, { at: '2026-03-01T00:00:00.000Z' }, { at: '2026-02-01T00:00:00.000Z' }]);
    assert.deepEqual(out.map((e) => e.at.slice(5, 7)), ['03', '02', '01']);
    assert.deepEqual(sortHistory(undefined), []);
  });
});

describe('manifest', () => {
  const cliRequire = createRequire(createRequire(import.meta.url).resolve('@forge/cli/package.json'));
  const manifest = cliRequire('yaml').parse(readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8'));
  test('the Rovo agent can read the verdict and the policy, and cannot reach the override tool', () => {
    assert.deepEqual(manifest.modules['rovo:agent'].map((a) => a.actions), [['evaluate-release-gate', 'get-policy-rules']]);
  });
  test('the MCP server exposes exactly the three tools', () => {
    assert.deepEqual(manifest.modules['rovo:mcp'][0].tools, ['evaluate-release-gate', 'get-policy-rules', 'record-gate-override']);
  });
  test('the admin page has its own resolver function, not shared with the issue panel', () => {
    assert.equal(manifest.modules['jira:adminPage'][0].resolver.function, 'admin-resolver');
    assert.equal(manifest.modules['jira:issuePanel'][0].resolver.function, 'panel-resolver');
  });
  test('scopes are exactly the ones the code uses', () => {
    assert.deepEqual([...manifest.permissions.scopes].sort(), ['read:confluence-content.summary', 'read:jira-user', 'read:jira-work', 'search:confluence', 'storage:app', 'write:jira-work']);
  });
});

// ---------------------------------------------------------------------------
// Admin resolver
// ---------------------------------------------------------------------------
const store = new Map();
let isAdmin = true;
let permissionDown = false;
let failSetOn = null;
let adminReply = null;
let storageOrder = 1;
const calls = [];

mock.module('@forge/kvs', {
  namedExports: {
    WhereConditions: { beginsWith: (v) => ({ beginsWith: v }) },
    kvs: {
      get: async (k) => store.get(k),
      set: async (k, v) => {
        if (failSetOn && k.startsWith(failSetOn)) throw new Error('storage down');
        store.set(k, JSON.parse(JSON.stringify(v)));
      },
      delete: async (k) => void store.delete(k),
      query: () => {
        let prefix = '';
        let cursorAt;
        const q = {
          where: (_f, c) => ((prefix = c.beginsWith), q),
          limit: () => q,
          cursor: (c) => ((cursorAt = c), q),
          getMany: async () => {
            // Pages of 100, in whatever order `storageOrder` says: real storage order is not documented.
            const all = [...store.entries()].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => storageOrder * a.localeCompare(b));
            const start = Number(cursorAt || 0);
            const results = all.slice(start, start + 100).map(([key, value]) => ({ key, value }));
            return { results, nextCursor: start + 100 < all.length ? String(start + 100) : undefined };
          },
        };
        return q;
      },
    },
  },
});
mock.module('@forge/resolver', { defaultExport: createRequire(import.meta.url)('@forge/resolver').default });
mock.module('@forge/api', {
  defaultExport: {
    asUser: () => ({
      requestJira: async (r) => {
        calls.push(r.value_);
        if (permissionDown) return { ok: false, status: 500, json: async () => ({}) };
        return { ok: true, status: 200, json: async () => adminReply ?? { permissions: { ADMINISTER: { havePermission: isAdmin } } } };
      },
    }),
    asApp: () => {
      throw new Error('the admin resolver must not act as the app');
    },
  },
  namedExports: { route: (await import('@forge/api')).route },
});

const { handler } = await import('../src/resolvers/admin.js');
const { getPolicyRules } = await import('../src/mcp/actions.js');
const invoke = (functionKey, payload, accountId = 'acc-admin') =>
  handler({ call: { functionKey, payload }, context: {} }, { principal: { accountId } });
const form = (over = {}) => ({
  ...Object.fromEntries(Object.entries(DEFAULTS).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : typeof v === 'number' ? String(v) : v])),
  ...over,
});

beforeEach(() => {
  store.clear();
  calls.length = 0;
  isAdmin = true;
  permissionDown = false;
  failSetOn = null;
  adminReply = null;
  storageOrder = 1;
  delete process.env.SHIPFENCE_POLICY;
});

describe('admin resolver', () => {
  test('getPolicy returns the effective policy, defaults and history, after an admin check as the viewer', async () => {
    const res = await invoke('getPolicy');
    assert.equal(res.ok, true);
    assert.deepEqual(res.data.policy, DEFAULTS);
    assert.deepEqual(res.data.history, []);
    assert.match(calls[0], /mypermissions\?permissions=ADMINISTER/);
  });

  test('the policy fingerprint is the one a verdict carries, and it follows a save', async () => {
    const { policyHash } = await import('../src/policy/receipt.js');
    const before = (await invoke('getPolicy')).data;
    assert.match(before.policyHash, /^[0-9a-f]{64}$/);
    assert.equal(before.policyHash, policyHash(DEFAULTS));
    const saved = await invoke('savePolicy', { policy: form({ maxStaleDocDays: '60' }) });
    assert.equal(saved.data.policyHash, policyHash({ maxStaleDocDays: 60 }));
    assert.notEqual(saved.data.policyHash, before.policyHash);
    // Saving the same values again changes nothing: the fingerprint is of the values, not of the save.
    assert.equal((await invoke('savePolicy', { policy: form({ maxStaleDocDays: '60' }) })).data.policyHash, saved.data.policyHash);
    isAdmin = false;
    assert.equal('data' in (await invoke('getPolicy')), false);
  });

  test('with an invalid or unreadable stored value the fingerprint is still given: the policy in effect, next to what blocks', async () => {
    const { policyHash } = await import('../src/policy/receipt.js');
    for (const record of [{ freezeWindows: 'none', maxStaleDocDays: 14 }, 'garbage']) {
      store.clear();
      store.set('policy:v1', record);
      const { data } = await invoke('getPolicy');
      assert.ok(data.blocking.includes('freezeWindows'));
      assert.equal(data.policyHash, policyHash(data.policy));
      assert.deepEqual(data.policy.freezeWindows, []);
    }
  });

  test('a non-admin can neither read nor change the policy', async () => {
    isAdmin = false;
    for (const [fn, payload] of [['getPolicy'], ['savePolicy', { policy: form({ failClosed: false }) }], ['resetPolicy']]) {
      const res = await invoke(fn, payload, 'acc-dev');
      assert.equal(res.ok, false, fn);
      assert.match(res.error, /Only Jira administrators/);
    }
    assert.equal(store.size, 0);
  });

  test('a malformed or truthy-but-not-true admin reply is not treated as admin', async () => {
    for (const reply of [{}, { permissions: {} }, { permissions: { ADMINISTER: { havePermission: 'true' } } }, { permissions: { ADMINISTER: {} } }, []]) {
      adminReply = reply;
      const res = await invoke('savePolicy', { policy: form({ failClosed: false }) });
      assert.equal(res.ok, false, JSON.stringify(reply));
    }
    assert.equal(store.size, 0);
  });

  test('if the admin check cannot be made, nothing is changed', async () => {
    permissionDown = true;
    const res = await invoke('savePolicy', { policy: form({ failClosed: false }) });
    assert.equal(res.ok, false);
    assert.equal(store.size, 0);
  });

  test('save stores the full policy and records who changed what', async () => {
    const res = await invoke('savePolicy', { policy: form({ maxStaleDocDays: '7', allowMcpOverrides: false }) });
    assert.equal(res.ok, true);
    assert.equal(res.data.policy.maxStaleDocDays, 7);
    assert.equal(res.data.policy.allowMcpOverrides, false);
    assert.deepEqual(store.get('policy:v1'), res.data.policy);
    assert.equal(res.data.history.length, 1);
    assert.equal(res.data.history[0].by, 'acc-admin');
    assert.equal(res.data.history[0].action, 'save');
    assert.deepEqual(res.data.history[0].changes, [
      { key: 'maxStaleDocDays', from: 30, to: 7 },
      { key: 'allowMcpOverrides', from: true, to: false },
    ]);
    assert.ok(!Number.isNaN(Date.parse(res.data.history[0].at)));
  });

  test('the saved policy is what the gate and the MCP policy tool then use', async () => {
    await invoke('savePolicy', { policy: form({ maxStaleDocDays: '7' }) });
    const out = await getPolicyRules();
    assert.equal(out.policy.maxStaleDocDays, 7);
    assert.ok(out.policyLastChangedAt);
  });

  test('an invalid value rejects the whole save and names the field', async () => {
    const res = await invoke('savePolicy', { policy: form({ maxStaleDocDays: 'thirty', failClosed: false }) });
    assert.equal(res.ok, false);
    assert.deepEqual(res.invalid, ['maxStaleDocDays']);
    assert.equal(store.size, 0); // failClosed was not loosened on the side
  });

  test('saving the same policy records nothing', async () => {
    await invoke('savePolicy', { policy: form() });
    assert.equal([...store.keys()].filter((k) => k.startsWith('policy-history:v1:')).length, 0);
  });

  test('the change is recorded before the policy is written: a loosened gate is never unrecorded', async () => {
    failSetOn = 'policy-history:v1:';
    const res = await invoke('savePolicy', { policy: form({ failClosed: false }) });
    assert.equal(res.ok, false);
    assert.equal(store.has('policy:v1'), false);
  });

  test('two admins saving at the same moment both leave a history entry', async () => {
    const [a, b] = await Promise.all([
      invoke('savePolicy', { policy: form({ maxStaleDocDays: '7' }) }, 'acc-admin'),
      invoke('savePolicy', { policy: form({ failClosed: false }) }, 'acc-admin-2'),
    ]);
    assert.equal(a.ok && b.ok, true);
    const history = (await invoke('getPolicy')).data.history;
    assert.deepEqual(history.map((h) => h.by).sort(), ['acc-admin', 'acc-admin-2']);
  });

  test('older changes are never pushed out of storage by newer ones', async () => {
    // Entries are ordered by their millisecond, so each save gets its own: two saves in one
    // millisecond would tie and make the newest twenty depend on chance.
    for (let i = 1; i <= 25; i += 1) {
      await invoke('savePolicy', { policy: form({ maxStaleDocDays: String(i) }) });
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.equal([...store.keys()].filter((k) => k.startsWith('policy-history:v1:')).length, 25);
    const shown = (await invoke('getPolicy')).data.history;
    assert.equal(shown.length, 20);
    assert.deepEqual(shown.map((h) => h.changes[0].to), Array.from({ length: 20 }, (_, i) => 25 - i));
    assert.ok(shown.every((h, i) => i === 0 || shown[i - 1].at > h.at));
  });

  test('the latest change is shown whatever order storage returns, even past one page of results', async () => {
    for (let i = 0; i < 130; i += 1) {
      const at = new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString();
      store.set(`policy-history:v1:old-${String(i).padStart(3, '0')}`, { at, by: 'acc-admin', action: 'save', changes: [{ key: 'maxStaleDocDays', from: i, to: i + 1 }] });
    }
    await invoke('savePolicy', { policy: form({ failClosed: false }) });
    for (const order of [1, -1]) {
      storageOrder = order;
      const shown = (await invoke('getPolicy')).data.history;
      assert.equal(shown.length, 20);
      assert.deepEqual(shown[0].changes, [{ key: 'failClosed', from: true, to: false }], `order ${order}`);
    }
  });

  test('a numeric value sent as a number past the ceiling is rejected', async () => {
    const res = await invoke('savePolicy', { policy: { ...form(), maxOpenBlockers: 999999, maxOverrideHours: 1e21 } });
    assert.equal(res.ok, false);
    assert.deepEqual(res.invalid.sort(), ['maxOpenBlockers', 'maxOverrideHours']);
    assert.equal(store.size, 0);
  });

  test('the recorder comes from the platform context, not the payload', async () => {
    const res = await invoke('savePolicy', { policy: form({ maxStaleDocDays: '7' }), accountId: 'acc-other', by: 'acc-other' });
    assert.equal(res.data.history[0].by, 'acc-admin');
  });

  test('reset removes the stored policy, falls back to the variable and defaults, and is recorded', async () => {
    process.env.SHIPFENCE_POLICY = JSON.stringify({ maxStaleDocDays: 14 });
    await invoke('savePolicy', { policy: form({ maxStaleDocDays: '7', failClosed: false }) });
    // History is ordered by its millisecond timestamp, so the two changes must not share one.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const res = await invoke('resetPolicy');
    assert.equal(res.ok, true);
    assert.equal(store.has('policy:v1'), false);
    assert.equal(res.data.policy.maxStaleDocDays, 14);
    assert.equal(res.data.policy.failClosed, true);
    assert.equal(res.data.history.length, 2);
    assert.equal(res.data.history[0].action, 'reset');
    assert.deepEqual(res.data.history[0].changes, [
      { key: 'maxStaleDocDays', from: 7, to: 14 },
      { key: 'failClosed', from: false, to: true },
    ]);
  });

  test('an unexpected failure shows a generic message', async () => {
    failSetOn = 'policy:v1';
    const res = await invoke('savePolicy', { policy: form({ maxStaleDocDays: '7' }) });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'ShipFence could not complete the request. Try again.');
  });
});

describe('admin resolver: presets, the release limit and change freeze windows', () => {
  const historyKeys = () => [...store.keys()].filter((k) => k.startsWith('policy-history:v1:'));
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5)); // history is ordered by millisecond
  const fresh = (over = {}) => ({ name: 'Holiday freeze', from: '2026-12-20T00:00Z', to: '2027-01-02T00:00:00Z', ...over });

  test('getPolicy returns the new settings at their defaults, with nothing blocking', async () => {
    const res = await invoke('getPolicy');
    assert.deepEqual(res.data.policy.freezeWindows, []);
    assert.equal(res.data.policy.maxUnfinishedIssues, null);
    assert.deepEqual(res.data.blocking, []);
  });

  test('saving a preset goes through the same validation and writes change history', async () => {
    const filled = { ...form(), ...Object.fromEntries(Object.entries(applyPreset('strict')).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : typeof v === 'number' ? String(v) : v])) };
    const res = await invoke('savePolicy', { policy: filled });
    assert.equal(res.ok, true);
    assert.deepEqual(res.data.policy, PRESETS.strict);
    assert.deepEqual(store.get('policy:v1'), res.data.policy);
    assert.equal(res.data.history.length, 1);
    assert.equal(res.data.history[0].by, 'acc-admin');
    assert.deepEqual(res.data.history[0].changes, [
      { key: 'maxStaleDocDays', from: 30, to: 14 },
      { key: 'maxOverrideHours', from: 72, to: 24 },
      { key: 'allowMcpOverrides', from: true, to: false },
    ]);
  });

  test('every preset saves, and saving the standard preset over the defaults records nothing', async () => {
    for (const name of ['strict', 'relaxed']) {
      const res = await invoke('savePolicy', { policy: PRESETS[name] });
      assert.equal(res.ok, true, name);
      assert.deepEqual(res.data.policy, PRESETS[name], name);
      assert.equal(res.data.policy.failClosed, true, name);
      await tick();
    }
    assert.equal(historyKeys().length, 2);
    store.clear();
    assert.equal((await invoke('savePolicy', { policy: PRESETS.standard })).ok, true);
    assert.equal(historyKeys().length, 0);
  });

  test('the release limit saves as a number, clears back to not set, and both are recorded', async () => {
    const set = await invoke('savePolicy', { policy: form({ maxUnfinishedIssues: '3' }) });
    assert.equal(set.data.policy.maxUnfinishedIssues, 3);
    assert.deepEqual(set.data.history[0].changes, [{ key: 'maxUnfinishedIssues', from: null, to: 3 }]);
    await tick();
    const cleared = await invoke('savePolicy', { policy: form({ maxUnfinishedIssues: '' }) });
    assert.equal(cleared.data.policy.maxUnfinishedIssues, null);
    assert.deepEqual(cleared.data.history[0].changes, [{ key: 'maxUnfinishedIssues', from: 3, to: null }]);
    const bad = await invoke('savePolicy', { policy: form({ maxUnfinishedIssues: 'lots' }) });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'INVALID_POLICY');
    assert.deepEqual(bad.invalid, ['maxUnfinishedIssues']);
    assert.equal(store.get('policy:v1').maxUnfinishedIssues, null);
  });

  const op = (operation, accountId) => invoke('saveFreezeWindows', { operation }, accountId);
  const add = (over = {}, accountId) => op({ op: 'add', window: fresh(over) }, accountId);
  const windowsOf = (res) => res.data.policy.freezeWindows;

  test('adding a freeze window gives it an id, stores it in UTC and records who added it', async () => {
    const res = await add();
    assert.equal(res.ok, true);
    const [w] = windowsOf(res);
    assert.match(w.id, /^holiday-free-[a-z0-9]+-[a-z0-9]+$/);
    assert.deepEqual(w, { id: w.id, name: 'Holiday freeze', from: '2026-12-20T00:00:00.000Z', to: '2027-01-02T00:00:00.000Z' });
    assert.deepEqual(store.get('policy:v1').freezeWindows, [w]);
    assert.equal(res.data.history.length, 1);
    assert.equal(res.data.history[0].by, 'acc-admin');
    assert.deepEqual(res.data.history[0].changes, [{ key: 'freezeWindows', change: 'added', window: w }]);
  });

  test('padded text is trimmed on the way in: the stored window has clean values', async () => {
    const res = await add({ name: '  Holiday freeze  ', from: ' 2026-12-20T00:00Z ', to: '\t2027-01-02T00:00:00Z\n' });
    assert.equal(res.ok, true, JSON.stringify(res));
    const [w] = store.get('policy:v1').freezeWindows;
    assert.deepEqual({ name: w.name, from: w.from, to: w.to }, { name: 'Holiday freeze', from: '2026-12-20T00:00:00.000Z', to: '2027-01-02T00:00:00.000Z' });
    await tick();
    const edited = await op({ op: 'edit', id: w.id, window: { name: ' Winter freeze ', from: ` ${w.from} `, to: ` ${w.to} ` } });
    assert.equal(store.get('policy:v1').freezeWindows[0].name, 'Winter freeze');
    assert.equal(edited.ok, true);
  });

  test('editing gives the window a new id; deleting removes it; each is recorded as one change', async () => {
    const [w] = windowsOf(await add());
    await tick();
    const edited = await op({ op: 'edit', id: w.id, window: { name: w.name, from: w.from, to: '2027-01-05T00:00:00.000Z' } });
    const [moved] = windowsOf(edited);
    assert.notEqual(moved.id, w.id);
    assert.deepEqual(moved, { ...w, id: moved.id, to: '2027-01-05T00:00:00.000Z' });
    assert.deepEqual(edited.data.history[0].changes, [{ key: 'freezeWindows', change: 'changed', from: w, to: moved }]);
    await tick();
    const same = await op({ op: 'edit', id: moved.id, window: { name: moved.name, from: moved.from, to: moved.to } });
    assert.deepEqual(windowsOf(same), [moved]); // nothing changed: same id, nothing recorded
    assert.equal(historyKeys().length, 2);
    const removed = await op({ op: 'delete', id: moved.id });
    assert.deepEqual(windowsOf(removed), []);
    assert.deepEqual(removed.data.history[0].changes, [{ key: 'freezeWindows', change: 'removed', window: moved }]);
    assert.equal(historyKeys().length, 3);
  });

  test('a window deleted and added again under the same name gets a new id, so an old override cannot cover it', async () => {
    const [first] = windowsOf(await add());
    await op({ op: 'delete', id: first.id });
    await tick();
    const [second] = windowsOf(await add());
    assert.notEqual(second.id, first.id);
  });

  test('the client never chooses an id: a deleted id cannot be brought back for a different window', async () => {
    const [old] = windowsOf(await add());
    await op({ op: 'delete', id: old.id });
    const other = { name: 'Audit freeze', from: '2027-02-01T09:00:00Z', to: '2027-02-05T17:00:00Z' };
    // As the new window's id, as an edit of the id that is gone, and as a whole list.
    for (const operation of [{ op: 'add', window: { ...other, id: old.id } }, { op: 'edit', id: old.id, window: other }, { op: 'add', id: old.id, window: { ...other, id: old.id } }]) {
      const res = await op(operation);
      assert.equal(res.ok, false, JSON.stringify(operation));
      assert.deepEqual(res.invalid, ['freezeWindows']);
    }
    assert.equal((await invoke('saveFreezeWindows', { windows: [{ ...other, id: old.id }] })).ok, false);
    assert.deepEqual(store.get('policy:v1').freezeWindows, []);
    // An id next to an add is not used either.
    const [made] = windowsOf(await op({ op: 'add', id: old.id, window: other }));
    assert.notEqual(made.id, old.id);
    assert.match(made.id, /^audit-freeze-[a-z0-9]+-[a-z0-9]+$/);
  });

  test('a freeze window save changes only the windows: every other stored setting stays', async () => {
    await invoke('savePolicy', { policy: form({ maxStaleDocDays: '7', maxUnfinishedIssues: '2', allowMcpOverrides: false }) });
    const before = store.get('policy:v1');
    const res = await add();
    assert.deepEqual({ ...res.data.policy, freezeWindows: [] }, before);
    assert.equal(res.data.policy.freezeWindows.length, 1);
  });

  test('two admins: a Policy tab loaded before a window was added saves without deleting it', async () => {
    // Admin A loads the page: no windows yet. A's form will keep saying so.
    const stale = (await invoke('getPolicy', undefined, 'acc-admin')).data.policy;
    assert.deepEqual(stale.freezeWindows, []);
    // Admin B adds a window.
    const [holiday] = windowsOf(await add({}, 'acc-admin-2'));
    await tick();
    // A changes the runbook days and saves, with the old (empty) window list in the payload,
    // and again with no window list at all.
    for (const [days, policy] of [['7', { ...form({ maxStaleDocDays: '7' }), freezeWindows: stale.freezeWindows }], ['8', Object.fromEntries(Object.entries(form({ maxStaleDocDays: '8' })).filter(([k]) => k !== 'freezeWindows'))]]) {
      const saved = await invoke('savePolicy', { policy }, 'acc-admin');
      assert.equal(saved.ok, true, days);
      assert.equal(saved.data.policy.maxStaleDocDays, Number(days));
      assert.deepEqual(saved.data.policy.freezeWindows, [holiday], days);
      assert.deepEqual(store.get('policy:v1').freezeWindows, [holiday], days);
      assert.deepEqual(saved.data.history[0].changes.map((c) => c.key), ['maxStaleDocDays'], days);
      await tick();
    }
    // Nothing in a Policy tab payload changes the windows: not other windows, not rubbish.
    for (const freezeWindows of [[{ id: 'mine', name: 'Mine', from: '2027-03-01T00:00:00Z', to: '2027-03-02T00:00:00Z' }], 'none', null, [{ id: holiday.id, name: 'Renamed', from: holiday.from, to: holiday.to }]]) {
      const saved = await invoke('savePolicy', { policy: { ...form({ maxStaleDocDays: '8' }), freezeWindows } });
      assert.equal(saved.ok, true, JSON.stringify(freezeWindows));
      assert.deepEqual(store.get('policy:v1').freezeWindows, [holiday]);
    }
    assert.equal(historyKeys().length, 3); // the add and the two real saves
  });

  test('two admins: each window change is applied to the stored list, so neither loses the other', async () => {
    const [a] = windowsOf(await add({ name: 'Holiday freeze' }, 'acc-admin'));
    await tick();
    // B's page still shows only A's window. B adds one; A deletes theirs from a page that never saw B's.
    const afterB = await add({ name: 'Audit freeze', from: '2027-02-01T09:00:00Z', to: '2027-02-05T17:00:00Z' }, 'acc-admin-2');
    assert.deepEqual(windowsOf(afterB).map((w) => w.name), ['Holiday freeze', 'Audit freeze']);
    await tick();
    const afterA = await op({ op: 'delete', id: a.id }, 'acc-admin');
    assert.deepEqual(windowsOf(afterA).map((w) => w.name), ['Audit freeze']);
    // Deleting what is already gone is refused and changes nothing.
    const again = await op({ op: 'delete', id: a.id }, 'acc-admin-2');
    assert.equal(again.ok, false);
    assert.match(again.error, /no longer in the stored policy/);
    assert.deepEqual(store.get('policy:v1').freezeWindows.map((w) => w.name), ['Audit freeze']);
  });

  test('an invalid window rejects the save, names the setting, and nothing is stored or recorded', async () => {
    const bad = [
      { op: 'add', window: fresh({ to: '2026-12-19T00:00:00Z' }) },
      { op: 'add', window: fresh({ from: '20 Dec 2026' }) },
      { op: 'add', window: fresh({ from: '2026-12-20T00:00:00+02:00' }) },
      { op: 'add', window: fresh({ from: '2026-12-20T00:00:00+00:00' }) },
      { op: 'add', window: fresh({ name: '' }) },
      { op: 'add', window: fresh({ name: 7 }) },
      { op: 'add', window: fresh({ effect: 'warn' }) },
      { op: 'add', window: fresh({ id: 'Bad Id' }) },
      { op: 'add', window: fresh({ id: 'holiday' }) },
      { op: 'add', window: [fresh()] },
      { op: 'add' },
      { op: 'edit', id: 'nothing', window: fresh() },
      { op: 'delete', id: 'nothing' },
      { op: 'delete' },
      { op: 'replace', windows: [] },
      [fresh()],
      [],
      'none',
      '',
      null,
      undefined,
    ];
    for (const operation of bad) {
      const res = await op(operation);
      assert.equal(res.ok, false, JSON.stringify(operation));
      assert.equal(res.code, 'INVALID_POLICY', JSON.stringify(operation));
      assert.deepEqual(res.invalid, ['freezeWindows'], JSON.stringify(operation));
    }
    assert.equal((await invoke('saveFreezeWindows')).ok, false);
    assert.equal((await invoke('saveFreezeWindows', { windows: [fresh()] })).ok, false); // the old whole-list call
    assert.equal(store.size, 0);
  });

  test('the list holds 20 windows; the 21st is rejected and the 20 stay', async () => {
    store.set('policy:v1', { freezeWindows: Array.from({ length: 20 }, (_, i) => ({ id: `w-${i}`, name: 'Holiday freeze', from: '2026-12-20T00:00:00.000Z', to: '2027-01-02T00:00:00.000Z' })) });
    const res = await add();
    assert.equal(res.ok, false);
    assert.deepEqual(res.invalid, ['freezeWindows']);
    assert.equal(store.get('policy:v1').freezeWindows.length, 20);
    assert.equal((await op({ op: 'delete', id: 'w-0' })).ok, true);
    assert.equal((await add()).ok, true);
    assert.equal(store.get('policy:v1').freezeWindows.length, 20);
  });

  test('a non-admin cannot change freeze windows, and a failed admin check changes nothing', async () => {
    isAdmin = false;
    const res = await add({}, 'acc-dev');
    assert.equal(res.ok, false);
    assert.equal(res.code, 'FORBIDDEN');
    isAdmin = true;
    permissionDown = true;
    assert.equal((await add()).ok, false);
    assert.equal(store.size, 0);
  });

  test('the recorder of a freeze window change comes from the platform context, not the payload', async () => {
    const res = await invoke('saveFreezeWindows', { operation: { op: 'add', window: fresh(), by: 'acc-other' }, by: 'acc-other', accountId: 'acc-other' });
    assert.equal(res.data.history[0].by, 'acc-admin');
  });

  test('the freeze change is recorded before it is stored', async () => {
    failSetOn = 'policy-history:v1:';
    const res = await add();
    assert.equal(res.ok, false);
    assert.equal(res.error, 'ShipFence could not complete the request. Try again.');
    assert.equal(store.has('policy:v1'), false);
  });

  test('an invalid stored value for a new key is reported as blocking, and the page still loads', async () => {
    process.env.SHIPFENCE_POLICY = JSON.stringify({ freezeWindows: [{ id: 'x', name: 'X', from: 'soon', to: 'later' }], maxUnfinishedIssues: 'many', maxStaleDocDays: 0 });
    const res = await invoke('getPolicy');
    assert.equal(res.ok, true);
    assert.deepEqual(res.data.invalid.sort(), ['freezeWindows', 'maxStaleDocDays', 'maxUnfinishedIssues']);
    assert.deepEqual(res.data.blocking, ['freezeWindows', 'maxUnfinishedIssues']);
    const out = await getPolicyRules();
    assert.deepEqual(out.blockingStoredKeys, ['freezeWindows', 'maxUnfinishedIssues']);
  });

  test('a freeze window save never replaces another invalid stored value on the side: it is rejected by name', async () => {
    process.env.SHIPFENCE_POLICY = JSON.stringify({ maxUnfinishedIssues: 'many' });
    const res = await add();
    assert.equal(res.ok, false);
    assert.deepEqual(res.invalid, ['maxUnfinishedIssues']);
    assert.equal(store.size, 0);
    assert.deepEqual((await invoke('getPolicy')).data.blocking, ['maxUnfinishedIssues']);
  });

  const clearInvalid = (accountId) => op({ op: 'clear-invalid' }, accountId);
  const codes = async () => {
    const { evaluateGate } = await import('../src/policy/engine.js');
    const { loadStoredPolicy } = await import('../src/lib/store.js');
    const r = evaluateGate({ target: 'project:SHIP', policy: await loadStoredPolicy(), now: '2026-12-10T12:00:00.000Z', issues: [], incidents: [], docs: [{ id: '1', title: 'Rollback runbook', lastUpdated: '2026-12-09T00:00:00.000Z' }] });
    return r.rules.filter((x) => ['CHANGE_FREEZE', 'RELEASE_SCOPE_COMPLETE'].includes(x.rule)).map((x) => x.code).join();
  };
  const WINDOWS_CLEARED = { key: 'freezeWindows', change: 'invalid-replaced', was: 'text', to: [] };
  const LIMIT_REPLACED = { key: 'maxUnfinishedIssues', change: 'invalid-replaced', was: 'text', to: null };

  describe('stored freeze windows that are not valid are repaired only by an explicit, recorded action', () => {
    test('Save policy does not repair them: the stored value is written back untouched and the gate keeps blocking', async () => {
      for (const broken of ['broken', [{ id: 'x', name: 'X', from: 'soon', to: 'later' }], { 0: 'x' }, 7, null]) {
        store.clear();
        store.set('policy:v1', { freezeWindows: broken, maxStaleDocDays: 30 });
        const label = JSON.stringify(broken);
        const saved = await invoke('savePolicy', { policy: form({ maxStaleDocDays: '7' }) });
        assert.equal(saved.ok, true, label);
        assert.equal(saved.data.policy.maxStaleDocDays, 7, label);
        assert.deepEqual(saved.data.blocking, ['freezeWindows'], label);
        assert.deepEqual(store.get('policy:v1').freezeWindows, broken, label);
        assert.equal(store.get('policy:v1').maxStaleDocDays, 7, label);
        assert.equal(await codes(), 'POLICY_INVALID,RELEASE_SCOPE_NOT_CHECKED', label);
        // Only the setting that was saved is in the history. Nothing says the windows were replaced.
        assert.deepEqual(saved.data.history.map((h) => h.changes), [[{ key: 'maxStaleDocDays', from: 30, to: 7 }]], label);
      }
    });

    test('nothing a Policy tab save sends can repair them either', async () => {
      store.set('policy:v1', { freezeWindows: 'broken' });
      for (const freezeWindows of [[], '', null, [{ id: 'a', name: 'A', from: '2027-03-01T00:00:00Z', to: '2027-03-02T00:00:00Z' }]]) {
        const saved = await invoke('savePolicy', { policy: { ...form(), freezeWindows } });
        assert.equal(saved.ok, true);
        assert.deepEqual(saved.data.blocking, ['freezeWindows']);
        assert.equal(store.get('policy:v1').freezeWindows, 'broken');
      }
      assert.equal(historyKeys().length, 0);
    });

    test('when the invalid value comes from the variable, Save policy leaves the storage record without one', async () => {
      process.env.SHIPFENCE_POLICY = JSON.stringify({ freezeWindows: 'none' });
      const saved = await invoke('savePolicy', { policy: form({ maxStaleDocDays: '7' }) });
      assert.equal(saved.ok, true);
      assert.deepEqual(saved.data.blocking, ['freezeWindows']);
      assert.equal(Object.hasOwn(store.get('policy:v1'), 'freezeWindows'), false);
      // So correcting the variable is enough: nothing stale was copied into storage.
      process.env.SHIPFENCE_POLICY = JSON.stringify({ freezeWindows: [] });
      assert.deepEqual((await invoke('getPolicy')).data.blocking, []);
    });

    test('add, edit and delete are refused while the stored windows are not valid', async () => {
      store.set('policy:v1', { freezeWindows: 'broken' });
      for (const operation of [{ op: 'add', window: fresh() }, { op: 'edit', id: 'x', window: fresh() }, { op: 'delete', id: 'x' }]) {
        const res = await op(operation);
        assert.equal(res.ok, false, operation.op);
        assert.equal(res.code, 'INVALID_POLICY', operation.op);
        assert.deepEqual(res.invalid, ['freezeWindows'], operation.op);
        assert.match(res.error, /cannot be read, so every gate is blocked\. Clear them/, operation.op);
      }
      assert.deepEqual(store.get('policy:v1'), { freezeWindows: 'broken' });
      assert.equal(historyKeys().length, 0);
    });

    test('clear-invalid sets them to an empty list, unblocks the gate and is recorded', async () => {
      store.set('policy:v1', { freezeWindows: 'broken', maxStaleDocDays: 7 });
      assert.equal(await codes(), 'POLICY_INVALID,RELEASE_SCOPE_NOT_CHECKED');
      const cleared = await clearInvalid();
      assert.equal(cleared.ok, true, JSON.stringify(cleared));
      assert.deepEqual(cleared.data.blocking, []);
      assert.deepEqual(store.get('policy:v1'), { freezeWindows: [], maxStaleDocDays: 7 });
      assert.equal(await codes(), 'OK,RELEASE_SCOPE_NOT_CHECKED');
      assert.equal(historyKeys().length, 1);
      assert.equal(cleared.data.history[0].by, 'acc-admin');
      assert.equal(cleared.data.history[0].action, 'clear-invalid');
      assert.deepEqual(cleared.data.history[0].changes, [WINDOWS_CLEARED]);
      assert.ok(!JSON.stringify(cleared.data.history).includes('broken'));
      // Windows can be added again afterwards.
      assert.equal((await add()).ok, true);
    });

    test('clear-invalid is accepted only when the stored windows are not valid', async () => {
      const refused = await clearInvalid();
      assert.equal(refused.ok, false);
      assert.equal(refused.code, 'INVALID_POLICY');
      assert.match(refused.error, /nothing to clear/);
      assert.equal(store.size, 0);
      const [w] = windowsOf(await add());
      await tick();
      // It can never be used to delete valid windows without going through each delete.
      for (const operation of [{ op: 'clear-invalid' }, { op: 'clear-invalid', force: true }, { op: 'clear-invalid', window: fresh() }]) {
        assert.equal((await op(operation)).ok, false);
      }
      assert.deepEqual(store.get('policy:v1').freezeWindows, [w]);
      assert.equal(historyKeys().length, 1); // the add
    });

    test('clear-invalid needs a Jira admin, and is recorded before it is stored', async () => {
      store.set('policy:v1', { freezeWindows: 'broken' });
      isAdmin = false;
      assert.equal((await clearInvalid('acc-dev')).code, 'FORBIDDEN');
      isAdmin = true;
      failSetOn = 'policy-history:v1:';
      assert.equal((await clearInvalid()).ok, false);
      assert.deepEqual(store.get('policy:v1'), { freezeWindows: 'broken' });
      assert.equal(await codes(), 'POLICY_INVALID,RELEASE_SCOPE_NOT_CHECKED');
    });

    test('clear-invalid touches nothing else: another invalid value stays, and keeps blocking', async () => {
      store.set('policy:v1', { freezeWindows: 'broken', maxUnfinishedIssues: 'many', maxStaleDocDays: 0 });
      const cleared = await clearInvalid();
      assert.equal(cleared.ok, true);
      assert.deepEqual(store.get('policy:v1'), { freezeWindows: [], maxUnfinishedIssues: 'many', maxStaleDocDays: 0 });
      assert.deepEqual(cleared.data.blocking, ['maxUnfinishedIssues']);
      assert.deepEqual(cleared.data.history[0].changes, [WINDOWS_CLEARED]);
      assert.equal(await codes(), 'OK,POLICY_INVALID');
    });

    test('clear-invalid works when the invalid value comes from the variable', async () => {
      process.env.SHIPFENCE_POLICY = JSON.stringify({ freezeWindows: 'none', maxStaleDocDays: 14 });
      assert.deepEqual((await invoke('getPolicy')).data.blocking, ['freezeWindows']);
      const cleared = await clearInvalid();
      assert.equal(cleared.ok, true);
      assert.deepEqual(cleared.data.blocking, []);
      assert.deepEqual(store.get('policy:v1'), { freezeWindows: [] });
      assert.equal(cleared.data.policy.maxStaleDocDays, 14);
      assert.deepEqual(cleared.data.history[0].changes, [WINDOWS_CLEARED]);
    });
  });

  // The reviewer's probe. Every gate was blocking with POLICY_INVALID. A save or a reset of
  // the defaults over the damaged values shows "no difference" between the fallback and the
  // new value. The moment a gate stops blocking must always leave a record, and for the
  // freeze windows it must be an action that says so: the clear, or the reset.
  describe('a gate that stops blocking always leaves a record', () => {
    const DAMAGED = { freezeWindows: 'broken', maxUnfinishedIssues: 'many' };

    test('saving the Policy tab repairs the limit, with a record, and leaves the windows invalid and blocking', async () => {
      store.set('policy:v1', { ...DAMAGED });
      assert.equal(await codes(), 'POLICY_INVALID,POLICY_INVALID');
      const saved = await invoke('savePolicy', { policy: form() });
      assert.equal(saved.ok, true);
      assert.equal(await codes(), 'POLICY_INVALID,RELEASE_SCOPE_NOT_CHECKED');
      assert.deepEqual(saved.data.blocking, ['freezeWindows']);
      assert.equal(store.get('policy:v1').freezeWindows, 'broken');
      assert.equal(historyKeys().length, 1);
      assert.equal(saved.data.history[0].by, 'acc-admin');
      assert.equal(saved.data.history[0].action, 'save');
      assert.deepEqual(saved.data.history[0].changes, [LIMIT_REPLACED]);
      assert.ok(!JSON.stringify(saved.data.history).includes('broken') && !JSON.stringify(saved.data.history).includes('many'));
    });

    test('the explicit clear then unblocks the windows, with its own record', async () => {
      store.set('policy:v1', { ...DAMAGED });
      await invoke('savePolicy', { policy: form() });
      await tick();
      const cleared = await clearInvalid();
      assert.equal(await codes(), 'OK,RELEASE_SCOPE_NOT_CHECKED');
      assert.deepEqual(cleared.data.blocking, []);
      assert.equal(historyKeys().length, 2);
      assert.equal(cleared.data.history[0].action, 'clear-invalid');
      assert.deepEqual(cleared.data.history[0].changes, [WINDOWS_CLEARED]);
    });

    test('resetting over invalid stored values unblocks both, and is recorded', async () => {
      store.set('policy:v1', { ...DAMAGED });
      const reset = await invoke('resetPolicy');
      assert.equal(reset.ok, true);
      assert.equal(await codes(), 'OK,RELEASE_SCOPE_NOT_CHECKED');
      assert.equal(reset.data.history[0].action, 'reset');
      assert.deepEqual(reset.data.history[0].changes, [WINDOWS_CLEARED, LIMIT_REPLACED]);
    });

    test('if the record cannot be written, the invalid values stay and the gates keep blocking', async () => {
      store.set('policy:v1', { ...DAMAGED });
      failSetOn = 'policy-history:v1:';
      assert.equal((await invoke('savePolicy', { policy: form() })).ok, false);
      assert.equal((await clearInvalid()).ok, false);
      assert.equal((await invoke('resetPolicy')).ok, false);
      assert.deepEqual(store.get('policy:v1'), DAMAGED);
      assert.equal(await codes(), 'POLICY_INVALID,POLICY_INVALID');
    });

    test('an invalid value with a strict default is recorded too, even when the new value equals the fallback', async () => {
      store.set('policy:v1', { maxStaleDocDays: 0, blockerLabels: [] });
      const saved = await invoke('savePolicy', { policy: form() });
      assert.deepEqual(saved.data.history[0].changes, [
        { key: 'blockerLabels', change: 'invalid-replaced', was: 'a list of 0 item(s)', to: ['security-critical'] },
        { key: 'maxStaleDocDays', change: 'invalid-replaced', was: 'a number', to: 30 },
      ]);
    });

    test('a reset that leaves a value invalid (it comes from the variable) does not claim it was replaced', async () => {
      process.env.SHIPFENCE_POLICY = JSON.stringify({ maxUnfinishedIssues: 'many' });
      store.set('policy:v1', { maxStaleDocDays: 7 });
      const reset = await invoke('resetPolicy');
      assert.deepEqual(reset.data.history[0].changes, [{ key: 'maxStaleDocDays', from: 7, to: 30 }]);
      assert.deepEqual(reset.data.blocking, ['maxUnfinishedIssues']);
    });
  });

  describe('a storage record that is not an object (damaged storage)', () => {
    const GARBAGE = ['garbage', '', 0, 7, true, false, [], [{ freezeWindows: [] }]];

    test('it is not "nothing stored": both fail-closed keys block, and the other keys keep their strict defaults', async () => {
      for (const record of GARBAGE) {
        store.clear();
        store.set('policy:v1', record);
        const label = JSON.stringify(record);
        assert.equal(await codes(), 'POLICY_INVALID,POLICY_INVALID', label);
        const page = await invoke('getPolicy');
        assert.equal(page.ok, true, label);
        assert.deepEqual(page.data.blocking, ['freezeWindows', 'maxUnfinishedIssues'], label);
        assert.deepEqual({ ...page.data.policy }, DEFAULTS, label);
        const out = await getPolicyRules();
        assert.deepEqual(out.blockingStoredKeys, ['freezeWindows', 'maxUnfinishedIssues'], label);
        assert.equal(out.policy.failClosed, true, label);
      }
    });

    test('it wins over a readable variable: what the variable says is not used for the two keys', async () => {
      process.env.SHIPFENCE_POLICY = JSON.stringify({ freezeWindows: [], maxUnfinishedIssues: 5, maxStaleDocDays: 14 });
      store.set('policy:v1', 'garbage');
      const page = await invoke('getPolicy');
      assert.deepEqual(page.data.blocking, ['freezeWindows', 'maxUnfinishedIssues']);
      assert.equal(page.data.policy.maxStaleDocDays, 14);
    });

    test('nothing stored still means the defaults', async () => {
      for (const record of [undefined, null]) {
        store.clear();
        if (record === null) store.set('policy:v1', null);
        assert.equal(await codes(), 'OK,RELEASE_SCOPE_NOT_CHECKED', String(record));
        assert.deepEqual((await invoke('getPolicy')).data.blocking, [], String(record));
      }
      store.set('policy:v1', {});
      assert.equal(await codes(), 'OK,RELEASE_SCOPE_NOT_CHECKED');
    });

    test('Save policy makes the record an object again and repairs the limit, with a record; the windows wait for the clear', async () => {
      store.set('policy:v1', 'garbage');
      const saved = await invoke('savePolicy', { policy: form({ maxUnfinishedIssues: '3' }) });
      assert.equal(saved.ok, true, JSON.stringify(saved));
      assert.equal(typeof store.get('policy:v1'), 'object');
      assert.equal(store.get('policy:v1').maxUnfinishedIssues, 3);
      assert.deepEqual(saved.data.blocking, ['freezeWindows']);
      assert.equal(await codes(), 'POLICY_INVALID,RELEASE_SCOPE_NOT_CHECKED');
      assert.deepEqual(saved.data.history[0].changes, [{ key: 'maxUnfinishedIssues', change: 'invalid-replaced', was: 'text', to: 3 }]);
      await tick();
      const cleared = await clearInvalid();
      assert.equal(cleared.ok, true);
      assert.deepEqual(cleared.data.blocking, []);
      assert.deepEqual(cleared.data.history[0].changes, [WINDOWS_CLEARED]);
      assert.equal(await codes(), 'OK,RELEASE_SCOPE_NOT_CHECKED');
      assert.ok(!JSON.stringify(cleared.data.history).includes('garbage'));
    });

    test('the clear alone repairs only the windows: the limit keeps blocking until it is saved', async () => {
      store.set('policy:v1', ['garbage']);
      const cleared = await clearInvalid();
      assert.equal(cleared.ok, true);
      assert.deepEqual(cleared.data.blocking, ['maxUnfinishedIssues']);
      assert.deepEqual(cleared.data.history[0].changes, [WINDOWS_CLEARED]);
      assert.equal(await codes(), 'OK,POLICY_INVALID');
    });

    test('Reset repairs it in one step and records both keys', async () => {
      store.set('policy:v1', 'garbage');
      const reset = await invoke('resetPolicy');
      assert.equal(reset.ok, true);
      assert.equal(store.has('policy:v1'), false);
      assert.deepEqual(reset.data.blocking, []);
      assert.equal(reset.data.history[0].action, 'reset');
      assert.deepEqual(reset.data.history[0].changes, [WINDOWS_CLEARED, LIMIT_REPLACED]);
      assert.equal(await codes(), 'OK,RELEASE_SCOPE_NOT_CHECKED');
    });

    test('if the record of the repair cannot be written, the damaged record stays and keeps blocking', async () => {
      store.set('policy:v1', 'garbage');
      failSetOn = 'policy-history:v1:';
      assert.equal((await invoke('savePolicy', { policy: form() })).ok, false);
      assert.equal((await invoke('resetPolicy')).ok, false);
      assert.equal((await clearInvalid()).ok, false);
      assert.equal(store.get('policy:v1'), 'garbage');
      assert.equal(await codes(), 'POLICY_INVALID,POLICY_INVALID');
    });
  });

  test('reset removes the freeze windows and the release limit, and records each', async () => {
    await add();
    await tick();
    await invoke('savePolicy', { policy: form({ maxUnfinishedIssues: '4' }) });
    assert.equal(store.get('policy:v1').freezeWindows.length, 1);
    await tick();
    const res = await invoke('resetPolicy');
    assert.deepEqual(res.data.policy.freezeWindows, []);
    assert.equal(res.data.policy.maxUnfinishedIssues, null);
    assert.equal(res.data.history[0].action, 'reset');
    assert.deepEqual(res.data.history[0].changes.map((c) => [c.key, c.change ?? c.to]), [['freezeWindows', 'removed'], ['maxUnfinishedIssues', null]]);
  });

  test('get-policy-rules returns the new settings and engine version 2', async () => {
    const [w] = windowsOf(await add());
    await invoke('savePolicy', { policy: form({ maxUnfinishedIssues: '0' }) });
    const out = await getPolicyRules();
    assert.equal(out.version, 2);
    assert.equal(out.engine, 'deterministic');
    assert.deepEqual(out.policy.freezeWindows, [{ id: w.id, name: 'Holiday freeze', from: '2026-12-20T00:00:00.000Z', to: '2027-01-02T00:00:00.000Z' }]);
    assert.equal(out.policy.maxUnfinishedIssues, 0);
    assert.deepEqual(out.invalidStoredKeys, []);
    assert.deepEqual(out.blockingStoredKeys, []);
    assert.deepEqual(Object.keys(out.policy), Object.keys(DEFAULT_POLICY));
  });
});

// Policy editing: pure helpers, then the admin resolver against mocked Forge storage and Jira.
import { test, describe, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { readFileSync } from 'node:fs';
import { parsePolicyForm, parseFreezeWindows, validatePolicy, diffPolicy, historyKey, sortHistory, newWindowId, withWindowIds } from '../src/policy/admin.js';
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
  test('a new window gets an id from its name and the time, and an id is never reused', () => {
    const now = '2026-12-10T12:00:00.000Z';
    const id = newWindowId('Holiday freeze (EU)!', now);
    assert.match(id, /^holiday-freeze-eu-[a-z0-9]{8,9}$/);
    assert.match(id, /^[a-z0-9-]{1,32}$/);
    assert.notEqual(newWindowId('Holiday freeze (EU)!', '2026-12-10T12:00:00.001Z'), id);
    assert.equal(newWindowId('Holiday freeze (EU)!', now, [id]), `${id}-2`);
    assert.equal(newWindowId('Holiday freeze (EU)!', now, [id, `${id}-2`]), `${id}-3`);
    for (const name of ['', '!!!', undefined, 'x'.repeat(60), 'Ünïcode name', '-- --']) {
      assert.match(newWindowId(name, now, [newWindowId(name, now)]), /^[a-z0-9][a-z0-9-]{0,31}$/, String(name));
    }
  });
  test('withWindowIds fills in missing ids only, and leaves anything unexpected for validation', () => {
    const now = '2026-12-10T12:00:00.000Z';
    const fresh = { name: 'Audit freeze', from: AUDIT.from, to: AUDIT.to };
    const out = withWindowIds([HOLIDAY, fresh, { ...fresh, id: '' }], now);
    assert.equal(out[0], HOLIDAY);
    assert.match(out[1].id, /^audit-freeze-[a-z0-9]+$/);
    assert.equal(out[2].id, `${out[1].id}-2`);
    assert.deepEqual(validatePolicy({ ...DEFAULTS, freezeWindows: out }).freezeWindows.length, 3);
    for (const odd of ['x', null, undefined, 5, { a: 1 }]) assert.equal(withWindowIds(odd, now), odd);
    assert.deepEqual(withWindowIds([null, 'x', { id: 7, name: 'n' }], now), [null, 'x', { id: 7, name: 'n' }]);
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
    for (let i = 1; i <= 25; i += 1) await invoke('savePolicy', { policy: form({ maxStaleDocDays: String(i) }) });
    assert.equal([...store.keys()].filter((k) => k.startsWith('policy-history:v1:')).length, 25);
    const shown = (await invoke('getPolicy')).data.history;
    assert.equal(shown.length, 20);
    // Saves in the same millisecond tie on time, so only the clear cases are asserted.
    const values = shown.map((h) => h.changes[0].to);
    assert.ok(values.includes(25));
    assert.ok(!values.includes(1));
    assert.ok(shown.every((h, i) => i === 0 || shown[i - 1].at >= h.at));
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

  test('adding a freeze window gives it an id, stores it in UTC and records who added it', async () => {
    const res = await invoke('saveFreezeWindows', { windows: [fresh()] });
    assert.equal(res.ok, true);
    const [w] = res.data.policy.freezeWindows;
    assert.match(w.id, /^holiday-freeze-[a-z0-9]+$/);
    assert.deepEqual(w, { id: w.id, name: 'Holiday freeze', from: '2026-12-20T00:00:00.000Z', to: '2027-01-02T00:00:00.000Z' });
    assert.deepEqual(store.get('policy:v1').freezeWindows, [w]);
    assert.equal(res.data.history.length, 1);
    assert.equal(res.data.history[0].by, 'acc-admin');
    assert.deepEqual(res.data.history[0].changes, [{ key: 'freezeWindows', change: 'added', window: w }]);
  });

  test('editing keeps the id; deleting removes the window; each is recorded', async () => {
    const [w] = (await invoke('saveFreezeWindows', { windows: [fresh()] })).data.policy.freezeWindows;
    await tick();
    const edited = await invoke('saveFreezeWindows', { windows: [{ ...w, to: '2027-01-05T00:00:00.000Z' }] });
    assert.equal(edited.data.policy.freezeWindows[0].id, w.id);
    assert.deepEqual(edited.data.history[0].changes, [{ key: 'freezeWindows', change: 'changed', from: w, to: { ...w, to: '2027-01-05T00:00:00.000Z' } }]);
    await tick();
    const removed = await invoke('saveFreezeWindows', { windows: [] });
    assert.deepEqual(removed.data.policy.freezeWindows, []);
    assert.deepEqual(removed.data.history[0].changes, [{ key: 'freezeWindows', change: 'removed', window: { ...w, to: '2027-01-05T00:00:00.000Z' } }]);
    assert.equal(historyKeys().length, 3);
  });

  test('a window deleted and added again under the same name gets a new id, so an old override cannot cover it', async () => {
    const [first] = (await invoke('saveFreezeWindows', { windows: [fresh()] })).data.policy.freezeWindows;
    await invoke('saveFreezeWindows', { windows: [] });
    await tick();
    const [second] = (await invoke('saveFreezeWindows', { windows: [fresh()] })).data.policy.freezeWindows;
    assert.notEqual(second.id, first.id);
  });

  test('a freeze window save changes only the windows: every other stored setting stays', async () => {
    await invoke('savePolicy', { policy: form({ maxStaleDocDays: '7', maxUnfinishedIssues: '2', allowMcpOverrides: false }) });
    const before = store.get('policy:v1');
    const res = await invoke('saveFreezeWindows', { windows: [fresh()] });
    assert.deepEqual({ ...res.data.policy, freezeWindows: [] }, before);
    assert.equal(res.data.policy.freezeWindows.length, 1);
  });

  test('an invalid window rejects the save, names the setting, and nothing is stored or recorded', async () => {
    const bad = [
      [fresh({ to: '2026-12-19T00:00:00Z' })],
      [fresh({ from: '20 Dec 2026' })],
      [fresh({ from: '2026-12-20T00:00:00+02:00' })],
      [fresh({ name: '' })],
      [fresh({ effect: 'warn' })],
      [fresh({ id: 'Bad Id' })],
      [fresh({ id: 'same' }), fresh({ id: 'same' })],
      Array.from({ length: 21 }, () => fresh()),
      'none',
      '',
      null,
      undefined,
      { 0: fresh() },
    ];
    for (const windows of bad) {
      const res = await invoke('saveFreezeWindows', { windows });
      assert.equal(res.ok, false, JSON.stringify(windows));
      assert.deepEqual(res.invalid, ['freezeWindows'], JSON.stringify(windows));
    }
    assert.equal((await invoke('saveFreezeWindows')).ok, false);
    assert.equal(store.size, 0);
  });

  test('the list holds 20 windows; the 21st is rejected and the 20 stay', async () => {
    const twenty = Array.from({ length: 20 }, (_, i) => fresh({ id: `w-${i}` }));
    assert.equal((await invoke('saveFreezeWindows', { windows: twenty })).ok, true);
    const res = await invoke('saveFreezeWindows', { windows: [...twenty, fresh()] });
    assert.equal(res.ok, false);
    assert.equal(store.get('policy:v1').freezeWindows.length, 20);
  });

  test('a non-admin cannot change freeze windows, and a failed admin check changes nothing', async () => {
    isAdmin = false;
    const res = await invoke('saveFreezeWindows', { windows: [fresh()] }, 'acc-dev');
    assert.equal(res.ok, false);
    assert.equal(res.code, 'FORBIDDEN');
    isAdmin = true;
    permissionDown = true;
    assert.equal((await invoke('saveFreezeWindows', { windows: [fresh()] })).ok, false);
    assert.equal(store.size, 0);
  });

  test('the recorder of a freeze window change comes from the platform context, not the payload', async () => {
    const res = await invoke('saveFreezeWindows', { windows: [fresh()], by: 'acc-other', accountId: 'acc-other' });
    assert.equal(res.data.history[0].by, 'acc-admin');
  });

  test('the freeze change is recorded before it is stored', async () => {
    failSetOn = 'policy-history:v1:';
    const res = await invoke('saveFreezeWindows', { windows: [] });
    assert.equal(res.ok, true); // no change, so nothing to record
    const add = await invoke('saveFreezeWindows', { windows: [fresh()] });
    assert.equal(add.ok, false);
    assert.equal(add.error, 'ShipFence could not complete the request. Try again.');
    assert.equal(store.has('policy:v1') && store.get('policy:v1').freezeWindows.length > 0, false);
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
    const res = await invoke('saveFreezeWindows', { windows: [fresh()] });
    assert.equal(res.ok, false);
    assert.deepEqual(res.invalid, ['maxUnfinishedIssues']);
    assert.equal(store.size, 0);
    assert.deepEqual((await invoke('getPolicy')).data.blocking, ['maxUnfinishedIssues']);
  });

  test('saving valid windows replaces an invalid stored list, and saving the policy clears every invalid value', async () => {
    process.env.SHIPFENCE_POLICY = JSON.stringify({ freezeWindows: 'none' });
    assert.deepEqual((await invoke('getPolicy')).data.blocking, ['freezeWindows']);
    const fixed = await invoke('saveFreezeWindows', { windows: [fresh()] });
    assert.equal(fixed.ok, true);
    assert.deepEqual(fixed.data.blocking, []);
    store.clear();
    process.env.SHIPFENCE_POLICY = JSON.stringify({ freezeWindows: 'none', maxUnfinishedIssues: 'many' });
    const saved = await invoke('savePolicy', { policy: form() });
    assert.equal(saved.ok, true);
    assert.deepEqual(saved.data.blocking, []);
    assert.deepEqual(saved.data.invalid, []);
  });

  test('reset removes the freeze windows and the release limit, and records each', async () => {
    await invoke('saveFreezeWindows', { windows: [fresh({ id: 'holiday' })] });
    await tick();
    await invoke('savePolicy', { policy: { ...form(), freezeWindows: store.get('policy:v1').freezeWindows, maxUnfinishedIssues: '4' } });
    await tick();
    const res = await invoke('resetPolicy');
    assert.deepEqual(res.data.policy.freezeWindows, []);
    assert.equal(res.data.policy.maxUnfinishedIssues, null);
    assert.equal(res.data.history[0].action, 'reset');
    assert.deepEqual(res.data.history[0].changes.map((c) => [c.key, c.change ?? c.to]), [['freezeWindows', 'removed'], ['maxUnfinishedIssues', null]]);
  });

  test('get-policy-rules returns the new settings and engine version 2', async () => {
    await invoke('saveFreezeWindows', { windows: [fresh({ id: 'holiday' })] });
    await invoke('savePolicy', { policy: { ...form(), freezeWindows: store.get('policy:v1').freezeWindows, maxUnfinishedIssues: '0' } });
    const out = await getPolicyRules();
    assert.equal(out.version, 2);
    assert.equal(out.engine, 'deterministic');
    assert.deepEqual(out.policy.freezeWindows, [{ id: 'holiday', name: 'Holiday freeze', from: '2026-12-20T00:00:00.000Z', to: '2027-01-02T00:00:00.000Z' }]);
    assert.equal(out.policy.maxUnfinishedIssues, 0);
    assert.deepEqual(out.invalidStoredKeys, []);
    assert.deepEqual(out.blockingStoredKeys, []);
    assert.deepEqual(Object.keys(out.policy), Object.keys(DEFAULT_POLICY));
  });
});

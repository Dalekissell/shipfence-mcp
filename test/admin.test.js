// Policy editing: pure helpers, then the admin resolver against mocked Forge storage and Jira.
import { test, describe, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { readFileSync } from 'node:fs';
import { parsePolicyForm, validatePolicy, diffPolicy, historyKey, sortHistory } from '../src/policy/admin.js';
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

describe('policy diff and history', () => {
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
  test('Jira is the required app and Confluence the optional one, so the runbook rule can read Confluence', () => {
    assert.deepEqual(manifest.app.compatibility, { jira: { required: true }, confluence: { required: false } });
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

// Policy editing: pure helpers, then the admin resolver against mocked Forge storage and Jira.
import { test, describe, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { parsePolicyForm, validatePolicy, diffPolicy, appendHistory, HISTORY_LIMIT } from '../src/policy/admin.js';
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
    const p = parsePolicyForm({ maxStaleDocDays: 'thirty', maxOverrideHours: '1.5', maxOpenBlockers: '-1', evil: 1, __proto__: { x: 1 } });
    assert.deepEqual(Object.keys(p).sort(), ['maxOpenBlockers', 'maxOverrideHours', 'maxStaleDocDays']);
    assert.throws(() => validatePolicy({ ...DEFAULTS, ...p }), (e) => e.code === 'INVALID_POLICY' && e.invalid.sort().join() === 'maxOpenBlockers,maxOverrideHours,maxStaleDocDays');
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
  test('history is newest first and capped', () => {
    let h = [];
    for (let i = 0; i < HISTORY_LIMIT + 5; i += 1) h = appendHistory(h, { at: String(i) });
    assert.equal(h.length, HISTORY_LIMIT);
    assert.equal(h[0].at, String(HISTORY_LIMIT + 4));
    assert.deepEqual(appendHistory('corrupt', { at: 'x' }), [{ at: 'x' }]);
  });
});

// ---------------------------------------------------------------------------
// Admin resolver
// ---------------------------------------------------------------------------
const store = new Map();
let isAdmin = true;
let permissionDown = false;
let failSetOn = null;
const calls = [];

mock.module('@forge/kvs', {
  namedExports: {
    WhereConditions: { beginsWith: (v) => ({ beginsWith: v }) },
    kvs: {
      get: async (k) => store.get(k),
      set: async (k, v) => {
        if (failSetOn === k) throw new Error('storage down');
        store.set(k, JSON.parse(JSON.stringify(v)));
      },
      delete: async (k) => void store.delete(k),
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
        return { ok: true, status: 200, json: async () => ({ permissions: { ADMINISTER: { havePermission: isAdmin } } }) };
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
    assert.equal(store.has('policy-history:v1'), false);
  });

  test('the change is recorded before the policy is written: a loosened gate is never unrecorded', async () => {
    failSetOn = 'policy-history:v1';
    const res = await invoke('savePolicy', { policy: form({ failClosed: false }) });
    assert.equal(res.ok, false);
    assert.equal(store.has('policy:v1'), false);
  });

  test('the recorder comes from the platform context, not the payload', async () => {
    const res = await invoke('savePolicy', { policy: form({ maxStaleDocDays: '7' }), accountId: 'acc-other', by: 'acc-other' });
    assert.equal(res.data.history[0].by, 'acc-admin');
  });

  test('reset removes the stored policy, falls back to the variable and defaults, and is recorded', async () => {
    process.env.SHIPFENCE_POLICY = JSON.stringify({ maxStaleDocDays: 14 });
    await invoke('savePolicy', { policy: form({ maxStaleDocDays: '7', failClosed: false }) });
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

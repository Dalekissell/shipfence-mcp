// The setup check when a probe itself throws. Every probe catches its own failures, so this
// cannot be reached through Jira or storage misbehaving: one probe is replaced by one that
// throws, to show that the resolver turns that into a failed row and never into a pass.
import { test, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const store = new Map();
mock.module('@forge/kvs', {
  namedExports: {
    WhereConditions: { beginsWith: (v) => ({ beginsWith: v }) },
    kvs: {
      get: async (k) => store.get(k),
      set: async (k, v) => void store.set(k, v),
      delete: async (k) => void store.delete(k),
      query: () => {
        const q = { where: () => q, limit: () => q, cursor: () => q, getMany: async () => ({ results: [] }) };
        return q;
      },
    },
  },
});
mock.module('@forge/resolver', { defaultExport: createRequire(import.meta.url)('@forge/resolver').default });

const reply = (body) => ({ ok: true, status: 200, json: async () => body });
const requester = () => ({
  async requestJira(r) {
    const path = r.value_ ?? String(r);
    if (path.startsWith('/rest/api/3/mypermissions')) return reply({ permissions: { ADMINISTER: { havePermission: true } } });
    if (path === '/rest/api/3/search/jql') return reply({ issues: [], isLast: true });
    if (path === '/rest/api/3/issuetype') return reply([{ id: '10005', name: '[System] Incident' }]);
    if (path.startsWith('/rest/api/3/project/search')) return reply({ values: [{ key: 'SHIP' }] });
    if (path.startsWith('/rest/api/3/user/permission/search')) return reply([{ accountId: 'acc-admin' }]);
    return { ok: false, status: 404, json: async () => ({}) };
  },
  async requestConfluence() {
    return reply({ _links: { base: 'https://demo.atlassian.net/wiki' }, results: [{ content: { id: '9001', type: 'page', title: 'Rollback runbook' }, lastModified: new Date().toISOString() }] });
  },
});
mock.module('@forge/api', {
  defaultExport: { asApp: requester, asUser: requester },
  namedExports: { route: (await import('@forge/api')).route },
});

// The real modules, with one probe in each swapped for one that throws.
const realStore = await import('../src/lib/store.js');
const realSources = await import('../src/lib/sources.js');
mock.module(new URL('../src/lib/store.js', import.meta.url).href, {
  namedExports: {
    ...realStore,
    probeStorage: async () => {
      throw new Error('probe blew up: secret detail');
    },
  },
});
mock.module(new URL('../src/lib/sources.js', import.meta.url).href, {
  namedExports: {
    ...realSources,
    probeJiraSearch: () => {
      throw new Error('thrown before any promise: secret detail');
    },
  },
});

const { handler } = await import('../src/resolvers/admin.js');

describe('setup check: a probe that throws', () => {
  test('its row fails, the other rows are still checked, and nothing of what was thrown comes back', async () => {
    const res = await handler({ call: { functionKey: 'healthCheck' }, context: {} }, { principal: { accountId: 'acc-admin' } });
    assert.equal(res.ok, true);
    const status = Object.fromEntries(res.data.rows.map((r) => [r.id, r.status]));
    assert.equal(status.storage, 'fail');
    assert.equal(status.jira, 'fail');
    assert.deepEqual([status.confluence, status.runbook, status.incidents, status.permission, status.policy], ['ok', 'ok', 'ok', 'ok', 'ok']);
    assert.equal(res.data.summary.attention, 2);
    assert.ok(!JSON.stringify(res).includes('secret detail'));
    for (const id of ['storage', 'jira']) assert.ok(res.data.rows.find((r) => r.id === id).fix.length > 10, id);
  });
});

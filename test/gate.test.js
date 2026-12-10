// Integration test of the Forge glue (gate runner + MCP actions) against a fake Atlassian
// site. @forge/kvs and @forge/api are mocked; the engine, query builders and fetchers are real.
import { test, describe, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
mock.module('@forge/kvs', {
  namedExports: {
    WhereConditions: { beginsWith: (v) => ({ beginsWith: v }) },
    kvs: {
      get: async (k) => store.get(k),
      set: async (k, v) => void store.set(k, v),
      query: () => {
        let prefix = '';
        const q = {
          where: (_f, c) => ((prefix = c.beginsWith), q),
          limit: () => q,
          cursor: () => q,
          getMany: async () => ({
            results: [...store.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value })),
          }),
        };
        return q;
      },
    },
  },
});

// Fake site state, reset per test.
let site;
const calls = [];
const json = (status, body) => ({ ok: status < 400, status, json: async () => body });

function fakeRequester() {
  const pathOf = (r) => r.value_ ?? String(r);
  return {
    async requestJira(r, init = {}) {
      const path = pathOf(r);
      calls.push({ path, init });
      if (path === '/rest/api/3/serverInfo') return json(200, { baseUrl: 'https://demo.atlassian.net' });
      if (path === '/rest/api/3/search/jql') {
        const { jql } = JSON.parse(init.body);
        if (jql.includes('issuetype = Incident')) return site.incidentsDown ? json(400, {}) : json(200, { issues: site.incidents, isLast: true });
        return json(200, { issues: site.issues.filter((i) => !site.releaseFilter || jql.includes(site.releaseFilter)), isLast: true });
      }
      if (path.startsWith('/rest/api/3/issue/') && path.includes('/comment')) {
        site.comments.push(JSON.parse(init.body));
        return json(201, { id: 'c1' });
      }
      if (path.startsWith('/rest/api/3/issue/')) {
        const key = path.split('/')[5].split('?')[0];
        const issue = site.gated[key];
        return issue ? json(200, { key, fields: issue }) : json(404, {});
      }
      if (path.startsWith('/rest/api/3/user/permission/search')) {
        return json(200, site.editors.map((accountId) => ({ accountId })));
      }
      return json(404, {});
    },
    async requestConfluence(r) {
      calls.push({ path: pathOf(r) });
      return json(200, { _links: { base: 'https://demo.atlassian.net/wiki' }, results: site.pages });
    },
  };
}

mock.module('@forge/api', {
  defaultExport: { asApp: () => fakeRequester(), asUser: () => fakeRequester() },
  namedExports: { route: (await import('@forge/api')).route },
});

const { evaluateReleaseGate, getPolicyRules, recordGateOverride } = await import('../src/mcp/actions.js');

const issue = (key, over = {}) => ({
  key,
  fields: { summary: `${key} summary`, priority: { name: 'Medium' }, labels: [], components: [], status: { statusCategory: { key: 'new' } }, ...over },
});
const page = (title, lastModified) => ({ content: { id: title, type: 'page', title, _links: { webui: `/spaces/OPS/pages/${title}` } }, lastModified });
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();

beforeEach(() => {
  store.clear();
  calls.length = 0;
  delete process.env.SHIPFENCE_POLICY;
  site = {
    issues: [],
    incidents: [],
    pages: [page('Payments rollback runbook', daysAgo(2))],
    gated: { 'SHIP-1': { labels: ['service:payments'], components: [], fixVersions: [{ name: 'v2.4.0' }] } },
    editors: ['acc-1'],
    comments: [],
  };
});

describe('evaluate-release-gate action', () => {
  test('clean release passes with score 100', async () => {
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' });
    assert.equal(r.verdict, 'PASS');
    assert.equal(r.score, 100);
  });

  test('derives release and service from the issue', async () => {
    await evaluateReleaseGate({ projectKey: 'SHIP-1' });
    const search = calls.find((c) => c.path === '/rest/api/3/search/jql' && !c.init.body.includes('Incident'));
    assert.match(JSON.parse(search.init.body).jql, /fixVersion = "v2.4.0"/);
    const cql = calls.find((c) => c.path.startsWith('/wiki/'));
    assert.match(decodeURIComponent(cql.path), /title ~ "payments"/);
  });

  test('open security blocker blocks with evidence link', async () => {
    site.issues = [issue('SHIP-7', { labels: ['security-critical'] })];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' });
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.failedRules[0].rule, 'NO_OPEN_BLOCKERS');
    assert.equal(r.evidenceLinks[0].url, 'https://demo.atlassian.net/browse/SHIP-7');
  });

  test('stale runbook warns', async () => {
    site.pages = [page('Payments rollback runbook', daysAgo(45))];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' });
    assert.equal(r.verdict, 'WARN');
    assert.equal(r.evidenceLinks[0].url, 'https://demo.atlassian.net/wiki/spaces/OPS/pages/Payments rollback runbook');
  });

  test('active P1 incident for the service blocks', async () => {
    site.incidents = [issue('OPS-3', { priority: { name: 'Highest' }, labels: ['service:payments'] })];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' });
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.failedRules[0].rule, 'NO_ACTIVE_INCIDENTS');
  });

  test('incident source failure fails closed', async () => {
    site.incidentsDown = true;
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' });
    assert.equal(r.verdict, 'BLOCK');
    assert.match(r.failedRules[0].message, /Could not verify/);
  });

  test('bad input returns INVALID_INPUT with a BLOCK verdict', async () => {
    const r = await evaluateReleaseGate({ projectKey: 'SHIP" OR 1=1' });
    assert.equal(r.error, 'INVALID_INPUT');
    assert.equal(r.verdict, 'BLOCK');
  });

  test('SHIPFENCE_POLICY variable is applied, stored policy wins over it', async () => {
    process.env.SHIPFENCE_POLICY = JSON.stringify({ maxStaleDocDays: 1, requireRollbackRunbook: false });
    store.set('policy:v1', { requireRollbackRunbook: true });
    const { policy } = await getPolicyRules();
    assert.equal(policy.maxStaleDocDays, 1);
    assert.equal(policy.requireRollbackRunbook, true);
  });

  test('malformed SHIPFENCE_POLICY is ignored', async () => {
    process.env.SHIPFENCE_POLICY = '{not json';
    const { policy } = await getPolicyRules();
    assert.equal(policy.maxStaleDocDays, 30);
  });
});

describe('record-gate-override action', () => {
  const req = { issueKey: 'SHIP-1', approver: 'Ana Lead', reason: 'CAB approved emergency fix', expiresHours: 4 };

  test('records, comments, and turns BLOCK into PASS (OVERRIDDEN)', async () => {
    site.issues = [issue('SHIP-7', { labels: ['security-critical'] })];
    const out = await recordGateOverride(req, { principal: { accountId: 'acc-1' } });
    assert.equal(out.recorded, true);
    assert.equal(site.comments.length, 1);
    assert.match(JSON.stringify(site.comments[0]), /CAB approved emergency fix/);
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' });
    assert.equal(r.verdict, 'PASS');
    assert.equal(r.verdictLabel, 'PASS (OVERRIDDEN)');
    assert.equal(r.rawVerdict, 'BLOCK');
    assert.equal(r.override.approver, 'Ana Lead');
  });

  test('refuses callers without edit permission and stores nothing', async () => {
    const out = await recordGateOverride(req, { principal: { accountId: 'acc-2' } });
    assert.equal(out.error, 'FORBIDDEN');
    assert.equal(store.size, 0);
    assert.equal(site.comments.length, 0);
  });

  test('refuses anonymous callers', async () => {
    const out = await recordGateOverride(req, undefined);
    assert.equal(out.error, 'FORBIDDEN');
  });

  test('rejects hours over the policy maximum', async () => {
    const out = await recordGateOverride({ ...req, expiresHours: 500 }, { principal: { accountId: 'acc-1' } });
    assert.equal(out.error, 'INVALID_OVERRIDE');
    assert.equal(store.size, 0);
  });

  test('override on one issue does not open the gate for another', async () => {
    site.gated['SHIP-2'] = { labels: ['service:payments'], components: [], fixVersions: [{ name: 'v2.4.0' }] };
    site.issues = [issue('SHIP-7', { labels: ['security-critical'] })];
    await recordGateOverride(req, { principal: { accountId: 'acc-1' } });
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-2' });
    assert.equal(r.verdict, 'BLOCK');
  });
});

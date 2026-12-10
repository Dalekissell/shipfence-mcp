// Integration tests of the Forge glue (gate runner, MCP actions, panel resolver) against a
// fake Atlassian site. @forge/kvs and @forge/api are mocked; the engine, query builders,
// fetchers, redaction and the real @forge/resolver are used as shipped.
import { test, describe, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

// The Forge bundler resolves the CommonJS default export; plain Node ESM needs it spelled out.
const RealResolver = createRequire(import.meta.url)('@forge/resolver').default;
mock.module('@forge/resolver', { defaultExport: RealResolver });

const store = new Map();
let failNextSet = false;
mock.module('@forge/kvs', {
  namedExports: {
    WhereConditions: { beginsWith: (v) => ({ beginsWith: v }) },
    kvs: {
      get: async (k) => store.get(k),
      set: async (k, v) => {
        if (failNextSet) {
          failNextSet = false;
          throw new Error('storage down');
        }
        store.set(k, v);
      },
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
const param = (path, name) => new URLSearchParams(path.split('?')[1] || '').get(name);

function fakeRequester(as) {
  const pathOf = (r) => r.value_ ?? String(r);
  return {
    async requestJira(r, init = {}) {
      const path = pathOf(r);
      calls.push({ as, path, init });
      if (path === '/rest/api/3/serverInfo') return json(200, { baseUrl: 'https://demo.atlassian.net' });
      if (path === '/rest/api/3/issuetype') return json(200, site.issueTypes);
      if (path === '/rest/api/3/search/jql') {
        const { jql, nextPageToken, maxResults } = JSON.parse(init.body);
        if (/^(project in .* AND )?issuetype in/.test(jql)) {
          return site.incidentsDown ? json(500, {}) : json(200, { issues: site.incidents, isLast: true });
        }
        if (site.jiraDown) return json(503, {});
        const start = Number(nextPageToken || 0);
        const page = site.issues.slice(start, start + maxResults);
        const more = start + maxResults < site.issues.length;
        return json(200, { issues: page, ...(more ? { nextPageToken: String(start + maxResults) } : { isLast: true }) });
      }
      if (path.startsWith('/rest/api/3/mypermissions')) {
        return json(200, { permissions: { EDIT_ISSUES: { havePermission: site.viewerCanEdit } } });
      }
      if (path.startsWith('/rest/api/3/user/permission/search')) {
        if (site.permissionLookupDown) return json(403, {});
        const list = param(path, 'permissions') === 'EDIT_ISSUES' ? site.editors : site.browsers;
        return json(200, list.filter((a) => a === param(path, 'accountId')).map((accountId) => ({ accountId })));
      }
      if (path.startsWith('/rest/api/3/issue/') && path.endsWith('/comment')) {
        if (site.commentsDown) return json(403, {});
        site.comments.push({ as, issueKey: path.split('/')[5], body: JSON.parse(init.body).body });
        return json(201, { id: 'c1' });
      }
      if (path.startsWith('/rest/api/3/issue/')) {
        const key = path.split('/')[5].split('?')[0];
        const issue = site.gated[key];
        return issue ? json(200, { key, fields: issue }) : json(404, {});
      }
      return json(404, {});
    },
    async requestConfluence(r) {
      calls.push({ as, path: pathOf(r) });
      if (site.confluenceDown) return json(401, {});
      return json(200, { _links: { base: 'https://demo.atlassian.net/wiki' }, results: site.pages });
    },
  };
}

mock.module('@forge/api', {
  defaultExport: { asApp: () => fakeRequester('app'), asUser: () => fakeRequester('user') },
  namedExports: { route: (await import('@forge/api')).route },
});

const { evaluateReleaseGate, getPolicyRules, recordGateOverride } = await import('../src/mcp/actions.js');
const { handler: panel } = await import('../src/resolvers/index.js');

const issue = (key, over = {}) => ({
  key,
  fields: { summary: `${key} summary`, priority: { name: 'Medium' }, labels: [], components: [], status: { statusCategory: { key: 'new' } }, ...over },
});
const page = (title, lastModified) => ({ content: { id: title, type: 'page', title, _links: { webui: `/spaces/OPS/pages/${title}` } }, lastModified });
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();
const SECURITY_BUG = issue('SHIP-7', { summary: 'SQL injection in refund endpoint', labels: ['security-critical'] });
const asCaller = (accountId) => ({ principal: { accountId } });
const invokePanel = (functionKey, payload, accountId = 'acc-1') =>
  panel({ call: { functionKey, payload }, context: { extension: { issue: { key: 'SHIP-1' } } } }, { principal: { accountId } });

beforeEach(() => {
  store.clear();
  calls.length = 0;
  failNextSet = false;
  delete process.env.SHIPFENCE_POLICY;
  site = {
    issues: [],
    incidents: [],
    issueTypes: [{ id: '10001', name: 'Task' }, { id: '10005', name: '[System] Incident' }, { id: '10009', name: '[System] Post-incident review' }],
    pages: [page('Payments rollback runbook', daysAgo(2))],
    gated: { 'SHIP-1': { labels: ['service:payments'], components: [], fixVersions: [{ name: 'v2.4.0' }] } },
    editors: ['acc-1'],
    browsers: ['acc-1', 'acc-reader'],
    viewerCanEdit: true,
    comments: [],
  };
});

describe('evaluate-release-gate action', () => {
  test('clean release passes with score 100, read as the app', async () => {
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, asCaller('acc-1'));
    assert.equal(r.verdict, 'PASS');
    assert.equal(r.score, 100);
    assert.deepEqual(r.warnings, []);
    assert.ok(calls.length > 0 && calls.every((c) => c.as === 'app'));
  });

  test('derives release and service from the issue', async () => {
    await evaluateReleaseGate({ projectKey: 'SHIP-1' }, asCaller('acc-1'));
    const search = calls.find((c) => c.path === '/rest/api/3/search/jql' && !c.init.body.includes('issuetype in'));
    assert.match(JSON.parse(search.init.body).jql, /fixVersion = "v2.4.0"/);
    const cql = calls.find((c) => c.path.startsWith('/wiki/'));
    assert.match(decodeURIComponent(cql.path), /title ~ "payments"/);
  });

  test('incident search uses the incident type id, not the post-incident review type', async () => {
    await evaluateReleaseGate({ issueKey: 'SHIP-1' }, asCaller('acc-1'));
    const search = calls.find((c) => c.path === '/rest/api/3/search/jql' && c.init.body.includes('issuetype in'));
    assert.match(JSON.parse(search.init.body).jql, /issuetype in \(10005\)/);
  });

  test('open security blocker blocks; a verified caller gets the summary and link', async () => {
    site.issues = [SECURITY_BUG];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, asCaller('acc-1'));
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.score, 60);
    assert.equal(r.failedRules[0].rule, 'NO_OPEN_BLOCKERS');
    assert.deepEqual(r.evidenceLinks[0], {
      rule: 'NO_OPEN_BLOCKERS',
      label: 'SHIP-7: SQL injection in refund endpoint',
      url: 'https://demo.atlassian.net/browse/SHIP-7',
    });
    assert.equal(r.evidenceRedacted, false);
  });

  test('a caller without Browse Projects is refused and learns nothing', async () => {
    site.issues = [SECURITY_BUG];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, asCaller('acc-outsider'));
    assert.equal(r.error, 'FORBIDDEN');
    assert.equal(r.verdict, 'BLOCK');
    assert.ok(!JSON.stringify(r).includes('SHIP-7'));
    assert.equal(calls.filter((c) => c.path === '/rest/api/3/search/jql').length, 0);
  });

  test('an unidentified caller gets the verdict with redacted evidence', async () => {
    site.issues = [SECURITY_BUG];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, undefined);
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.evidenceRedacted, true);
    assert.equal(r.evidenceLinks[0].label, 'SHIP-7');
    assert.ok(!JSON.stringify(r).includes('SQL injection'));
  });

  test('if the permission lookup fails, evidence is redacted rather than trusted', async () => {
    site.issues = [SECURITY_BUG];
    site.permissionLookupDown = true;
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, asCaller('acc-1'));
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.evidenceRedacted, true);
    assert.ok(!JSON.stringify(r).includes('SQL injection'));
  });

  test('a blocker on a later results page is still found', async () => {
    site.issues = [...Array.from({ length: 250 }, (_, i) => issue(`SHIP-${100 + i}`)), SECURITY_BUG];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, asCaller('acc-1'));
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.failedRules[0].rule, 'NO_OPEN_BLOCKERS');
  });

  test('more open issues than the read cap fails closed instead of passing on a partial read', async () => {
    site.issues = Array.from({ length: 1001 }, (_, i) => issue(`SHIP-${100 + i}`));
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, asCaller('acc-1'));
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.rules[0].code, 'SOURCE_UNAVAILABLE');
    assert.match(r.failedRules[0].message, /more than 1000/);
  });

  test('stale runbook warns', async () => {
    site.pages = [page('Payments rollback runbook', daysAgo(45))];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, asCaller('acc-1'));
    assert.equal(r.verdict, 'WARN');
    assert.equal(r.score, 85);
    assert.equal(r.evidenceLinks[0].url, 'https://demo.atlassian.net/wiki/spaces/OPS/pages/Payments rollback runbook');
  });

  test('active P1 incident for the service blocks; other services do not', async () => {
    site.incidents = [issue('OPS-3', { priority: { name: 'Highest' }, labels: ['service:payments'] })];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, asCaller('acc-1'));
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.failedRules[0].rule, 'NO_ACTIVE_INCIDENTS');
    assert.equal(r.evidenceLinks[0].label, 'OPS-3 [P1]'); // another project: key only, even when verified

    site.incidents = [issue('OPS-3', { priority: { name: 'Highest' }, labels: ['service:search'] })];
    assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-1' }, asCaller('acc-1'))).verdict, 'PASS');
  });

  test('a site with no incident issue type passes the incident rule and says so', async () => {
    site.issueTypes = [{ id: '10001', name: 'Task' }];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, asCaller('acc-1'));
    assert.equal(r.verdict, 'PASS');
    assert.equal(r.warnings[0].rule, 'COVERAGE');
    assert.match(r.warnings[0].message, /No incident issue type/);
  });

  test('each unreadable source fails closed', async () => {
    for (const [flag, rule] of [['jiraDown', 'NO_OPEN_BLOCKERS'], ['incidentsDown', 'NO_ACTIVE_INCIDENTS'], ['confluenceDown', 'RUNBOOK_FRESHNESS']]) {
      site[flag] = true;
      const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, asCaller('acc-1'));
      assert.equal(r.verdict, 'BLOCK', flag);
      assert.deepEqual(r.failedRules.map((f) => f.rule), [rule]);
      assert.match(r.failedRules[0].message, /Could not verify/);
      site[flag] = false;
    }
  });

  test('bad input returns INVALID_INPUT with a BLOCK verdict and makes no calls', async () => {
    const r = await evaluateReleaseGate({ projectKey: 'SHIP" OR 1=1' }, asCaller('acc-1'));
    assert.equal(r.error, 'INVALID_INPUT');
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(calls.length, 0);
  });
});

describe('get-policy-rules action', () => {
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
    site.issues = [SECURITY_BUG];
    const out = await recordGateOverride(req, asCaller('acc-1'));
    assert.equal(out.recorded, true);
    assert.deepEqual(out.covers, [{ rule: 'NO_OPEN_BLOCKERS', code: 'OPEN_BLOCKERS', ids: ['SHIP-7'] }]);
    assert.equal(site.comments.length, 1);
    assert.equal(site.comments[0].issueKey, 'SHIP-1');
    const comment = JSON.stringify(site.comments[0].body);
    assert.match(comment, /CAB approved emergency fix/);
    assert.match(comment, /"type":"mention","attrs":\{"id":"acc-1"\}/);
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, asCaller('acc-1'));
    assert.equal(r.verdict, 'PASS');
    assert.equal(r.verdictLabel, 'PASS (OVERRIDDEN)');
    assert.equal(r.rawVerdict, 'BLOCK');
    assert.equal(r.score, 60);
    assert.equal(r.override.approver, 'Ana Lead');
  });

  test('the override stops applying when a new blocker appears', async () => {
    site.issues = [SECURITY_BUG];
    await recordGateOverride(req, asCaller('acc-1'));
    site.issues = [SECURITY_BUG, issue('SHIP-8', { priority: { name: 'Highest' } })];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, asCaller('acc-1'));
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.override, null);
  });

  test('refuses when the gate is not blocked', async () => {
    const out = await recordGateOverride(req, asCaller('acc-1'));
    assert.equal(out.error, 'INVALID_OVERRIDE');
    assert.match(out.message, /not blocked/);
    assert.equal(store.size, 0);
    assert.equal(site.comments.length, 0);
  });

  test('refuses callers without Edit Issues, before reading anything', async () => {
    site.issues = [SECURITY_BUG];
    const out = await recordGateOverride(req, asCaller('acc-reader'));
    assert.equal(out.error, 'FORBIDDEN');
    assert.equal('verdict' in out, false);
    assert.equal(store.size, 0);
    assert.equal(site.comments.length, 0);
    assert.equal(calls.filter((c) => c.path === '/rest/api/3/search/jql').length, 0);
  });

  test('refuses anonymous callers', async () => {
    site.issues = [SECURITY_BUG];
    assert.equal((await recordGateOverride(req, undefined)).error, 'FORBIDDEN');
    assert.equal(store.size, 0);
  });

  test('refuses when the permission lookup itself fails', async () => {
    site.issues = [SECURITY_BUG];
    site.permissionLookupDown = true;
    const out = await recordGateOverride(req, asCaller('acc-1'));
    assert.equal(out.error, 'GATE_ERROR');
    assert.equal(store.size, 0);
  });

  test('rejects hours over the policy maximum', async () => {
    site.issues = [SECURITY_BUG];
    const out = await recordGateOverride({ ...req, expiresHours: 500 }, asCaller('acc-1'));
    assert.equal(out.error, 'INVALID_OVERRIDE');
    assert.equal(store.size, 0);
    assert.equal(site.comments.length, 0);
  });

  test('no audit comment, no override', async () => {
    site.issues = [SECURITY_BUG];
    site.commentsDown = true;
    const out = await recordGateOverride(req, asCaller('acc-1'));
    assert.equal(out.error, 'GATE_ERROR');
    assert.equal(store.size, 0);
  });

  test('if storage fails after the comment, the gate stays closed', async () => {
    site.issues = [SECURITY_BUG];
    failNextSet = true;
    const out = await recordGateOverride(req, asCaller('acc-1'));
    assert.equal(out.error, 'GATE_ERROR');
    assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-1' }, asCaller('acc-1'))).verdict, 'BLOCK');
  });

  test('override on one issue does not open the gate for another', async () => {
    site.gated['SHIP-2'] = { labels: ['service:payments'], components: [], fixVersions: [{ name: 'v2.4.0' }] };
    site.gated['SHIP-10'] = site.gated['SHIP-2'];
    site.issues = [SECURITY_BUG];
    await recordGateOverride(req, asCaller('acc-1'));
    assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-2' }, asCaller('acc-1'))).verdict, 'BLOCK');
    assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-10' }, asCaller('acc-1'))).verdict, 'BLOCK');
  });

  test('a project-level gate cannot be overridden through the issue-only action', async () => {
    site.issues = [SECURITY_BUG];
    const out = await recordGateOverride({ ...req, issueKey: 'SHIP' }, asCaller('acc-1'));
    assert.equal(out.error, 'INVALID_INPUT');
    assert.equal(store.size, 0);
  });
});

describe('Jira panel resolver', () => {
  test('evaluates the context issue as the viewing user, with full evidence', async () => {
    site.issues = [SECURITY_BUG];
    const res = await invokePanel('evaluate');
    assert.equal(res.ok, true);
    assert.equal(res.data.verdict, 'BLOCK');
    assert.equal(res.data.rules[0].evidence[0].label, 'SHIP-7: SQL injection in refund endpoint');
    assert.ok(calls.every((c) => c.as === 'user'));
  });

  test('override: needs Edit Issues, checked as the viewer', async () => {
    site.issues = [SECURITY_BUG];
    site.viewerCanEdit = false;
    const res = await invokePanel('override', { approver: 'Ana Lead', reason: 'CAB approved emergency fix', expiresHours: 4 });
    assert.equal(res.ok, false);
    assert.match(res.error, /Edit Issues/);
    assert.equal(store.size, 0);
    assert.equal(site.comments.length, 0);
  });

  test('override: records for the context issue and the next evaluation is overridden', async () => {
    site.issues = [SECURITY_BUG];
    const res = await invokePanel('override', { approver: 'Ana Lead', reason: 'CAB approved emergency fix', expiresHours: 4, issueKey: 'OTHER-9' });
    assert.equal(res.ok, true);
    assert.equal(site.comments[0].issueKey, 'SHIP-1'); // payload cannot redirect the override
    assert.equal(site.comments[0].as, 'user');
    assert.equal((await invokePanel('evaluate')).data.verdictLabel, 'PASS (OVERRIDDEN)');
  });

  test('override: invalid form input comes back as a readable error', async () => {
    site.issues = [SECURITY_BUG];
    const res = await invokePanel('override', { approver: 'Ana Lead', reason: 'short', expiresHours: 4 });
    assert.equal(res.ok, false);
    assert.match(res.error, /reason must be at least 10 characters/);
  });
});

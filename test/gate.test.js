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
const projectOf = (issueKey) => issueKey.split('-')[0];

function fakeRequester(as) {
  const pathOf = (r) => r.value_ ?? String(r);
  return {
    async requestJira(r, init = {}) {
      const path = pathOf(r);
      calls.push({ as, path, init });
      if (site.explode) throw new Error(site.explode);
      if (site.explodeSearch && path === '/rest/api/3/search/jql') throw new Error(site.explodeSearch);
      if (path === '/rest/api/3/serverInfo') return json(200, { baseUrl: 'https://demo.atlassian.net' });
      if (path === '/rest/api/3/issuetype') return json(200, site.issueTypes);
      if (path === '/rest/api/3/search/jql') {
        const { jql, nextPageToken, maxResults } = JSON.parse(init.body);
        if (/^(project in .* AND )?issuetype in/.test(jql)) {
          return site.incidentsDown ? json(500, {}) : json(200, { issues: site.incidents, isLast: true });
        }
        if (site.jiraDown) return json(503, {});
        if (site.searchReply) return json(200, site.searchReply);
        const start = Number(nextPageToken || 0);
        const page = site.issues.slice(start, start + maxResults);
        const more = start + maxResults < site.issues.length;
        return json(200, { issues: page, ...(more ? { nextPageToken: String(start + maxResults) } : { isLast: true }) });
      }
      if (path === '/rest/api/3/issue/bulkfetch') {
        const { issueIdsOrKeys } = JSON.parse(init.body);
        return json(200, { issues: issueIdsOrKeys.filter((k) => !site.hiddenFromViewer.includes(k)).map((key) => ({ key })) });
      }
      if (path.startsWith('/rest/api/3/mypermissions')) {
        return json(200, { permissions: { EDIT_ISSUES: { havePermission: site.viewerCanEdit } } });
      }
      if (path.startsWith('/rest/api/3/user/permission/search')) {
        if (site.permissionLookupDown) return json(403, {});
        const accountId = param(path, 'accountId');
        const issueKey = param(path, 'issueKey');
        const project = issueKey ? projectOf(issueKey) : param(path, 'projectKey');
        const permission = param(path, 'permissions');
        let ok = (site.grants[permission]?.[project] || []).includes(accountId);
        if (issueKey && site.securityLevel.includes(issueKey)) ok = ok && accountId === 'acc-sec';
        return json(200, ok ? [{ accountId }] : site.lookupReturnsOthers ? [{ accountId: 'someone-else' }] : []);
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
const { recordOverride } = await import('../src/lib/gate.js');
const { validate: validateTransition } = await import('../src/workflow/validator.js');

const issue = (key, over = {}) => ({
  key,
  fields: { summary: `${key} summary`, priority: { name: 'Medium' }, labels: [], components: [], status: { statusCategory: { key: 'new' } }, ...over },
});
const page = (title, lastModified, type = 'page') => ({ content: { id: title, type, title, _links: { webui: `/spaces/OPS/pages/${title}` } }, lastModified });
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();
const SECURITY_BUG = issue('SHIP-7', { summary: 'SQL injection in refund endpoint', labels: ['security-critical'] });
const asCaller = (accountId) => ({ principal: { accountId } });
const DEV = asCaller('acc-dev'); // browses and edits SHIP
const ADMIN = asCaller('acc-admin'); // also administers SHIP
const invokePanel = (functionKey, payload, accountId = 'acc-dev') =>
  panel({ call: { functionKey, payload }, context: { extension: { issue: { key: 'SHIP-1' } } } }, { principal: { accountId } });
const searches = () => calls.filter((c) => c.path === '/rest/api/3/search/jql');
const blockerSearches = () => searches().filter((c) => !c.init.body.includes('issuetype in'));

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
    grants: {
      BROWSE_PROJECTS: { SHIP: ['acc-dev', 'acc-admin', 'acc-sec'], OPS: ['acc-admin'] },
      EDIT_ISSUES: { SHIP: ['acc-dev', 'acc-admin'] },
      ADMINISTER_PROJECTS: { SHIP: ['acc-admin'] },
    },
    securityLevel: [],
    hiddenFromViewer: [],
    viewerCanEdit: true,
    comments: [],
  };
});

describe('evaluate-release-gate action', () => {
  test('clean release passes with score 100, read as the app', async () => {
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'PASS');
    assert.equal(r.score, 100);
    assert.deepEqual(r.warnings, []);
    assert.deepEqual(r.scope, { projectKey: 'SHIP', issueKey: 'SHIP-1', releaseTag: 'v2.4.0', serviceName: 'payments' });
    assert.ok(calls.length > 0 && calls.every((c) => c.as === 'app'));
  });

  test('derives release and service from the issue', async () => {
    await evaluateReleaseGate({ projectKey: 'SHIP-1' }, DEV);
    assert.match(JSON.parse(blockerSearches()[0].init.body).jql, /fixVersion = "v2.4.0"/);
    const cql = calls.find((c) => c.path.startsWith('/wiki/'));
    assert.match(decodeURIComponent(cql.path), /title ~ "payments"/);
  });

  test("the issue's own release and service win: a caller cannot narrow the check to hide a failure", async () => {
    site.incidents = [issue('OPS-3', { priority: { name: 'Highest' }, labels: ['service:payments'] })];
    site.issues = [SECURITY_BUG];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1', serviceName: 'nothing-here', releaseTag: 'v0.0.0' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.deepEqual(r.failedRules.map((f) => f.rule), ['NO_OPEN_BLOCKERS', 'NO_ACTIVE_INCIDENTS']);
    assert.equal(r.scope.serviceName, 'payments');
    assert.equal(r.scope.releaseTag, 'v2.4.0');
    assert.doesNotMatch(JSON.parse(blockerSearches()[0].init.body).jql, /v0\.0\.0/);
  });

  test('an issue with no release or service is checked wide; caller values cannot narrow it', async () => {
    site.gated['SHIP-1'] = { labels: [], components: [], fixVersions: [] };
    site.issues = [SECURITY_BUG];
    site.incidents = [issue('OPS-3', { priority: { name: 'Highest' }, labels: ['service:search'] })];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1', serviceName: 'payments', releaseTag: 'v0.0.0' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.deepEqual(r.failedRules.map((f) => f.rule), ['NO_OPEN_BLOCKERS', 'NO_ACTIVE_INCIDENTS']);
    assert.deepEqual(r.scope, { projectKey: 'SHIP', issueKey: 'SHIP-1', releaseTag: null, serviceName: null });
    assert.deepEqual(r.warnings.map((w) => w.rule), ['SCOPE', 'SCOPE']);
    assert.match(r.warnings[0].message, /was ignored/);
    assert.doesNotMatch(JSON.parse(blockerSearches()[0].init.body).jql, /fixVersion/);
  });

  test('repeating the issue\'s own values raises no warning', async () => {
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1', serviceName: 'payments', releaseTag: 'v2.4.0' }, DEV);
    assert.deepEqual(r.warnings, []);
  });

  test('if the gated issue cannot be read, the gate is blocked and caller values are not used instead', async () => {
    delete site.gated['SHIP-1'];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1', serviceName: 'nothing-here', releaseTag: 'v0.0.0' }, DEV);
    assert.equal(r.error, 'GATE_ERROR');
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(searches().length, 0);
  });

  test('a project-level gate uses the caller scope as given', async () => {
    const r = await evaluateReleaseGate({ projectKey: 'SHIP', releaseTag: 'v9', serviceName: 'search' }, DEV);
    assert.deepEqual(r.scope, { projectKey: 'SHIP', issueKey: null, releaseTag: 'v9', serviceName: 'search' });
    assert.equal(r.target, 'release:SHIP:v9');
  });

  test('incident search uses the incident type id, not the post-incident review type', async () => {
    await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    const search = searches().find((c) => c.init.body.includes('issuetype in'));
    assert.match(JSON.parse(search.init.body).jql, /^issuetype in \(10005\)/);
  });

  test('incidentProjectKeys from stored policy narrows the incident search', async () => {
    store.set('policy:v1', { incidentProjectKeys: ['OPS'] });
    await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    const search = searches().find((c) => c.init.body.includes('issuetype in'));
    assert.match(JSON.parse(search.init.body).jql, /^project in \("OPS"\) AND issuetype in/);
  });

  test('open security blocker blocks; the caller sees the summary of an issue they can browse', async () => {
    site.issues = [SECURITY_BUG];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.score, 60);
    assert.equal(r.failedRules[0].rule, 'NO_OPEN_BLOCKERS');
    assert.deepEqual(r.evidenceLinks[0], {
      rule: 'NO_OPEN_BLOCKERS',
      label: 'SHIP-7: SQL injection in refund endpoint',
      url: 'https://demo.atlassian.net/browse/SHIP-7',
    });
    assert.equal(r.evidenceRedacted, true); // the runbook title is always withheld
  });

  test('an issue under a security level still blocks, but its summary is withheld', async () => {
    site.issues = [SECURITY_BUG];
    site.securityLevel = ['SHIP-7'];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.evidenceLinks[0].label, 'SHIP-7');
    assert.ok(!JSON.stringify(r).includes('SQL injection'));
    const sec = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, asCaller('acc-sec'));
    assert.equal(sec.evidenceLinks[0].label, 'SHIP-7: SQL injection in refund endpoint');
  });

  test('an incident in a project the caller cannot browse blocks with key and severity only', async () => {
    site.incidents = [issue('OPS-3', { summary: 'Card processor outage', priority: { name: 'Highest' }, labels: ['service:payments'] })];
    const dev = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(dev.verdict, 'BLOCK');
    assert.equal(dev.failedRules[0].rule, 'NO_ACTIVE_INCIDENTS');
    assert.equal(dev.evidenceLinks[0].label, 'OPS-3 [P1]');
    assert.ok(!JSON.stringify(dev).includes('Card processor'));
    const admin = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, ADMIN);
    assert.match(admin.evidenceLinks[0].label, /Card processor outage/);
  });

  test('incidents for other services do not block; a component matches like a label', async () => {
    site.incidents = [issue('OPS-3', { priority: { name: 'Highest' }, labels: ['service:search'] })];
    assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV)).verdict, 'PASS');
    site.incidents = [issue('OPS-4', { priority: { name: 'Highest' }, components: [{ name: 'payments' }] })];
    assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV)).verdict, 'BLOCK');
  });

  test('a caller without Browse Projects is refused and learns nothing', async () => {
    site.issues = [SECURITY_BUG];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, asCaller('acc-outsider'));
    assert.equal(r.error, 'FORBIDDEN');
    assert.equal(r.verdict, 'BLOCK');
    assert.ok(!JSON.stringify(r).includes('SHIP-7'));
    assert.equal(searches().length, 0);
  });

  test('the access check is for the requested project, not any project', async () => {
    const r = await evaluateReleaseGate({ projectKey: 'OPS' }, DEV); // DEV browses SHIP only
    assert.equal(r.error, 'FORBIDDEN');
    assert.equal(searches().length, 0);
    await evaluateReleaseGate({ projectKey: 'SHIP' }, DEV);
    const lookup = calls.filter((c) => c.path.startsWith('/rest/api/3/user/permission/search')).at(-1);
    assert.equal(param(lookup.path, 'projectKey'), 'SHIP');
    assert.equal(param(lookup.path, 'permissions'), 'BROWSE_PROJECTS');
  });

  test('an unidentified caller is refused before any call is made', async () => {
    site.issues = [SECURITY_BUG];
    for (const ctx of [undefined, {}, { principal: {} }, { principal: { accountId: '  ' } }]) {
      const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, ctx);
      assert.equal(r.error, 'FORBIDDEN');
      assert.equal(r.verdict, 'BLOCK');
    }
    assert.equal(calls.length, 0);
  });

  test('identity comes from the platform context; an account id in the payload is ignored', async () => {
    site.issues = [SECURITY_BUG];
    const spoof = { issueKey: 'SHIP-1', context: { accountId: 'acc-dev', principal: { accountId: 'acc-dev' } }, accountId: 'acc-dev' };
    assert.equal((await evaluateReleaseGate(spoof, undefined)).error, 'FORBIDDEN');
    assert.equal((await evaluateReleaseGate(spoof, asCaller('acc-outsider'))).error, 'FORBIDDEN');
    assert.equal(searches().length, 0);
  });

  test('if the permission lookup fails, the caller is refused', async () => {
    site.issues = [SECURITY_BUG];
    site.permissionLookupDown = true;
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.error, 'FORBIDDEN');
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(searches().length, 0);
  });

  test('a lookup that returns a different account is not a match', async () => {
    site.lookupReturnsOthers = true;
    assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-1' }, asCaller('acc-outsider'))).error, 'FORBIDDEN');
  });

  test('pagination: sends the page token, reads every page, finds a blocker on the last one', async () => {
    site.issues = [...Array.from({ length: 250 }, (_, i) => issue(`SHIP-${100 + i}`)), SECURITY_BUG];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.failedRules[0].rule, 'NO_OPEN_BLOCKERS');
    assert.deepEqual(blockerSearches().map((c) => JSON.parse(c.init.body).nextPageToken), [undefined, '100', '200']);
  });

  test('pagination stops when the reply says it is the last page', async () => {
    site.searchReply = { issues: [], nextPageToken: 'stale', isLast: true };
    await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(blockerSearches().length, 1);
  });

  test('more open issues than the read cap fails closed instead of passing on a partial read', async () => {
    site.issues = Array.from({ length: 1001 }, (_, i) => issue(`SHIP-${100 + i}`));
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.rules[0].code, 'SOURCE_UNAVAILABLE');
    assert.match(r.failedRules[0].message, /more than 1000/);
  });

  test('a search reply with no issue list is unreadable, not empty', async () => {
    site.searchReply = { total: 0 };
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.rules[0].code, 'SOURCE_UNAVAILABLE');
  });

  test('stale runbook warns; the page title is withheld but the link is given', async () => {
    site.pages = [page('Payments rollback runbook', daysAgo(45))];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'WARN');
    assert.equal(r.score, 85);
    assert.equal(r.evidenceLinks[0].url, 'https://demo.atlassian.net/wiki/spaces/OPS/pages/Payments rollback runbook');
    assert.equal(r.evidenceLinks[0].label, 'Runbook page (45 day(s) old)');
  });

  test('a blog post is not a runbook', async () => {
    site.pages = [page('Payments rollback runbook', daysAgo(1), 'blogpost')];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.rules[2].code, 'NO_RUNBOOK');
  });

  test('a site with no incident issue type warns until an admin turns the incident check off', async () => {
    site.issueTypes = [{ id: '10001', name: 'Task' }];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'WARN');
    assert.equal(r.rules[1].code, 'NO_INCIDENT_TYPE');
    assert.equal(r.warnings[0].rule, 'NO_ACTIVE_INCIDENTS');

    store.set('policy:v1', { checkIncidents: false });
    calls.length = 0;
    const off = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(off.verdict, 'PASS');
    assert.equal(off.rules[1].code, 'INCIDENT_CHECK_OFF');
    assert.equal(calls.filter((c) => c.path === '/rest/api/3/issuetype').length, 0);
  });

  test('a misspelt incident type name cannot hide a P1: the gate warns instead of passing', async () => {
    site.incidents = [issue('OPS-3', { priority: { name: 'Highest' }, labels: ['service:payments'] })];
    store.set('policy:v1', { incidentIssueTypes: ['Incidnet'] });
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'WARN');
    assert.equal(r.rules[1].code, 'NO_INCIDENT_TYPE');
  });

  test('with incident projects configured, a missing incident type is a failed read, not a pass', async () => {
    site.issueTypes = [{ id: '10001', name: 'Task' }];
    store.set('policy:v1', { incidentProjectKeys: ['OPS'] });
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.rules[1].code, 'SOURCE_UNAVAILABLE');
    assert.match(r.failedRules[0].message, /no incident issue type is visible/);
  });

  test('each unreadable source fails closed', async () => {
    for (const [flag, rule] of [['jiraDown', 'NO_OPEN_BLOCKERS'], ['incidentsDown', 'NO_ACTIVE_INCIDENTS'], ['confluenceDown', 'RUNBOOK_FRESHNESS']]) {
      site[flag] = true;
      const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
      assert.equal(r.verdict, 'BLOCK', flag);
      assert.deepEqual(r.failedRules.map((f) => f.rule), [rule]);
      assert.match(r.failedRules[0].message, /Could not verify/);
      site[flag] = false;
    }
  });

  test('stored policy reaches the engine and changes the verdict', async () => {
    site.jiraDown = true;
    store.set('policy:v1', { failClosed: false });
    assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV)).verdict, 'WARN');
    site.jiraDown = false;
    site.issues = [SECURITY_BUG];
    store.set('policy:v1', { maxOpenBlockers: 1 });
    assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV)).verdict, 'WARN');
  });

  test('bad input returns INVALID_INPUT with a BLOCK verdict and makes no calls', async () => {
    const r = await evaluateReleaseGate({ projectKey: 'SHIP" OR 1=1' }, DEV);
    assert.equal(r.error, 'INVALID_INPUT');
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(calls.length, 0);
  });

  test('an unexpected failure returns a generic message, never the internal error text', async () => {
    site.explode = 'ECONNRESET token=abc123 internal-host.example';
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.ok(!JSON.stringify(r).includes('abc123'));
    assert.ok(!JSON.stringify(r).includes('internal-host'));
  });
});

describe('error text', () => {
  test('a thrown network error inside a source read is reported generically in the rule message', async () => {
    site.explodeSearch = 'ECONNRESET token=abc123 internal-host.example';
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.match(r.failedRules[0].message, /Could not verify: jira lookup failed \(request failed\)/);
    assert.ok(!JSON.stringify(r).includes('abc123'));
    const viaPanel = await invokePanel('evaluate');
    assert.ok(!JSON.stringify(viaPanel).includes('abc123'));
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

  test('a project admin records one: audit comment, stored record, PASS (OVERRIDDEN)', async () => {
    site.issues = [SECURITY_BUG];
    const out = await recordGateOverride(req, ADMIN);
    assert.equal(out.recorded, true);
    assert.equal(out.recordedBy, 'acc-admin');
    assert.deepEqual(out.covers, [{ rule: 'NO_OPEN_BLOCKERS', code: 'OPEN_BLOCKERS', ids: ['SHIP-7'] }]);
    assert.equal(site.comments.length, 1);
    assert.equal(site.comments[0].issueKey, 'SHIP-1');
    const comment = JSON.stringify(site.comments[0].body);
    assert.match(comment, /CAB approved emergency fix/);
    assert.match(comment, /"type":"mention","attrs":\{"id":"acc-admin"\}/);
    const stored = [...store.values()][0];
    assert.equal(stored.recordedBy, 'acc-admin');
    assert.equal(stored.target, 'SHIP-1');
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'PASS');
    assert.equal(r.verdictLabel, 'PASS (OVERRIDDEN)');
    assert.equal(r.rawVerdict, 'BLOCK');
    assert.equal(r.score, 60);
    assert.equal(r.override.approver, 'Ana Lead');
    assert.equal(r.override.recordedBy, 'acc-admin');
  });

  test('a developer with Edit Issues but not Administer Projects cannot self-approve through MCP', async () => {
    site.issues = [SECURITY_BUG];
    const out = await recordGateOverride(req, DEV);
    assert.equal(out.error, 'FORBIDDEN');
    assert.equal('verdict' in out, false);
    assert.equal(store.size, 0);
    assert.equal(site.comments.length, 0);
    assert.equal(searches().length, 0);
    const lookup = calls.find((c) => c.path.startsWith('/rest/api/3/user/permission/search'));
    assert.equal(param(lookup.path, 'permissions'), 'ADMINISTER_PROJECTS');
    assert.equal(param(lookup.path, 'issueKey'), 'SHIP-1');
  });

  test('policy can turn MCP overrides off entirely', async () => {
    site.issues = [SECURITY_BUG];
    store.set('policy:v1', { allowMcpOverrides: false });
    const out = await recordGateOverride(req, ADMIN);
    assert.equal(out.error, 'FORBIDDEN');
    assert.match(out.message, /turned off by policy/);
    assert.equal(store.size, 1); // only the policy
    assert.equal(site.comments.length, 0);
  });

  test('the override stops applying when a new blocker appears', async () => {
    site.issues = [SECURITY_BUG];
    await recordGateOverride(req, ADMIN);
    site.issues = [SECURITY_BUG, issue('SHIP-8', { priority: { name: 'Highest' } })];
    const r = await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV);
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.override, null);
  });

  test('an outage cannot be overridden, and an override does not survive a later outage', async () => {
    site.confluenceDown = true;
    const out = await recordGateOverride(req, ADMIN);
    assert.equal(out.error, 'INVALID_OVERRIDE');
    assert.equal(site.comments.length, 0);

    site.confluenceDown = false;
    site.issues = [SECURITY_BUG];
    assert.equal((await recordGateOverride(req, ADMIN)).recorded, true);
    site.jiraDown = true;
    assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV)).verdict, 'BLOCK');
  });

  test('refuses when the gate is not blocked', async () => {
    const out = await recordGateOverride(req, ADMIN);
    assert.equal(out.error, 'INVALID_OVERRIDE');
    assert.match(out.message, /not blocked/);
    assert.equal(store.size, 0);
    assert.equal(site.comments.length, 0);
  });

  test('refuses anonymous callers before any call is made; payload identity is ignored', async () => {
    site.issues = [SECURITY_BUG];
    const spoof = { ...req, context: { accountId: 'acc-admin', principal: { accountId: 'acc-admin' } } };
    assert.equal((await recordGateOverride(spoof, undefined)).error, 'FORBIDDEN');
    assert.equal(calls.length, 0);
    assert.equal((await recordGateOverride(spoof, DEV)).error, 'FORBIDDEN');
    assert.equal(store.size, 0);
    assert.equal(site.comments.length, 0);
  });

  test('refuses when the permission lookup itself fails', async () => {
    site.issues = [SECURITY_BUG];
    site.permissionLookupDown = true;
    const out = await recordGateOverride(req, ADMIN);
    assert.equal(out.error, 'GATE_ERROR');
    assert.equal(store.size, 0);
    assert.equal(site.comments.length, 0);
  });

  test('rejects hours over the policy maximum', async () => {
    site.issues = [SECURITY_BUG];
    const out = await recordGateOverride({ ...req, expiresHours: 500 }, ADMIN);
    assert.equal(out.error, 'INVALID_OVERRIDE');
    assert.equal(store.size, 0);
    assert.equal(site.comments.length, 0);
  });

  test('no audit comment, no override', async () => {
    site.issues = [SECURITY_BUG];
    site.commentsDown = true;
    const out = await recordGateOverride(req, ADMIN);
    assert.equal(out.error, 'GATE_ERROR');
    assert.equal(store.size, 0);
  });

  test('if storage fails after the comment, the gate stays closed', async () => {
    site.issues = [SECURITY_BUG];
    failNextSet = true;
    const out = await recordGateOverride(req, ADMIN);
    assert.equal(out.error, 'GATE_ERROR');
    assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-1' }, DEV)).verdict, 'BLOCK');
  });

  test('override on one issue does not open the gate for another', async () => {
    site.gated['SHIP-2'] = { labels: ['service:payments'], components: [], fixVersions: [{ name: 'v2.4.0' }] };
    site.gated['SHIP-10'] = site.gated['SHIP-2'];
    site.issues = [SECURITY_BUG];
    await recordGateOverride(req, ADMIN);
    assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-2' }, DEV)).verdict, 'BLOCK');
    assert.equal((await evaluateReleaseGate({ issueKey: 'SHIP-10' }, DEV)).verdict, 'BLOCK');
  });

  test('issue keys are normalised; a project key is not accepted', async () => {
    site.issues = [SECURITY_BUG];
    assert.equal((await recordGateOverride({ ...req, issueKey: 'SHIP' }, ADMIN)).error, 'INVALID_INPUT');
    assert.equal(store.size, 0);
    const out = await recordGateOverride({ ...req, issueKey: 'ship-1' }, ADMIN);
    assert.equal(out.issueKey, 'SHIP-1');
  });
});

describe('recordOverride (shared)', () => {
  const input = { issueKey: 'SHIP-1', approver: 'Ana Lead', reason: 'CAB approved emergency fix', expiresHours: 4 };

  test('refuses when no permission check is supplied', async () => {
    site.issues = [SECURITY_BUG];
    const app = fakeRequester('app');
    await assert.rejects(recordOverride(input, { reader: app, writer: app }), { code: 'FORBIDDEN' });
    assert.equal(store.size, 0);
    assert.equal(site.comments.length, 0);
  });

  test('the permission check must return exactly true, and is asked about the right issue', async () => {
    site.issues = [SECURITY_BUG];
    const app = fakeRequester('app');
    const asked = [];
    for (const answer of [false, undefined, 'yes', 1]) {
      await assert.rejects(recordOverride(input, { reader: app, writer: app, canEdit: async (k) => (asked.push(k), answer) }), { code: 'FORBIDDEN' });
    }
    assert.deepEqual([...new Set(asked)], ['SHIP-1']);
    assert.equal(store.size, 0);
  });
});

describe('Jira panel resolver', () => {
  test('the verdict is read as the app; summaries are shown for issues the viewer can see', async () => {
    site.issues = [SECURITY_BUG];
    const res = await invokePanel('evaluate');
    assert.equal(res.ok, true);
    assert.equal(res.data.verdict, 'BLOCK');
    assert.equal(res.data.rules[0].evidence[0].label, 'SHIP-7: SQL injection in refund endpoint');
    assert.ok(searches().every((c) => c.as === 'app'));
    assert.equal(calls.find((c) => c.path === '/rest/api/3/issue/bulkfetch').as, 'user');
  });

  test('a blocker the viewer cannot see still blocks, shown by key only', async () => {
    site.issues = [SECURITY_BUG];
    site.hiddenFromViewer = ['SHIP-7'];
    const res = await invokePanel('evaluate');
    assert.equal(res.data.verdict, 'BLOCK');
    assert.equal(res.data.rules[0].evidence[0].label, 'SHIP-7');
    assert.ok(!JSON.stringify(res).includes('SQL injection'));
  });

  test('override: needs Edit Issues, checked as the viewer', async () => {
    site.issues = [SECURITY_BUG];
    site.viewerCanEdit = false;
    const res = await invokePanel('override', { approver: 'Ana Lead', reason: 'CAB approved emergency fix', expiresHours: 4 });
    assert.equal(res.ok, false);
    assert.match(res.error, /permission/);
    assert.equal(store.size, 0);
    assert.equal(site.comments.length, 0);
    assert.equal(calls.find((c) => c.path.startsWith('/rest/api/3/mypermissions')).as, 'user');
  });

  test('override: records for the context issue as the viewer; payload cannot redirect or re-attribute it', async () => {
    site.issues = [SECURITY_BUG];
    const res = await invokePanel('override', { approver: 'Ana Lead', reason: 'CAB approved emergency fix', expiresHours: 4, issueKey: 'OTHER-9', accountId: 'acc-admin', recordedBy: 'acc-admin' });
    assert.equal(res.ok, true);
    assert.equal(site.comments[0].issueKey, 'SHIP-1');
    assert.equal(site.comments[0].as, 'user');
    assert.equal([...store.values()][0].recordedBy, 'acc-dev');
    assert.equal((await invokePanel('evaluate')).data.verdictLabel, 'PASS (OVERRIDDEN)');
  });

  test('override: invalid form input comes back as a readable error', async () => {
    site.issues = [SECURITY_BUG];
    const res = await invokePanel('override', { approver: 'Ana Lead', reason: 'short', expiresHours: 4 });
    assert.equal(res.ok, false);
    assert.match(res.error, /reason must be at least 10 characters/);
  });

  test('an unexpected failure shows a generic message, never the internal error text', async () => {
    site.explode = 'ECONNRESET token=abc123';
    const res = await invokePanel('evaluate');
    assert.equal(res.ok, false);
    assert.equal(res.error, 'ShipFence could not run the gate. Try again.');
  });
});

describe('workflow validator against the site', () => {
  const transition = (key = 'SHIP-1') => validateTransition({ issue: { id: '1', key }, user: { accountId: 'acc-nobody' }, configuration: { verdict: 'PASS' }, modifiedFields: { labels: null }, transition: { to: { id: '3' } } });
  const issueReads = () => calls.filter((c) => c.path.startsWith('/rest/api/3/issue/') && !c.path.endsWith('/comment') && !c.path.includes('bulkfetch'));
  const readOnlyAsAppFor = (key) => {
    assert.ok(calls.length > 0 && calls.every((c) => c.as === 'app'), 'every call is made as the app');
    assert.ok(issueReads().length > 0 && issueReads().every((c) => c.path.split('/')[5].split('?')[0] === key), `only ${key} is read as the gated issue`);
    assert.ok(calls.every((c) => !JSON.stringify(c).includes('acc-nobody')), 'the transitioning account is never sent anywhere');
    assert.deepEqual(site.comments, []);
  };

  test('a clean release transitions; the gate is read as the app whoever transitions', async () => {
    assert.deepEqual(await transition(), { result: true });
    readOnlyAsAppFor('SHIP-1');
  });

  test('an open blocker refuses the transition, naming the key and never the summary', async () => {
    site.issues = [SECURITY_BUG];
    const r = await transition();
    assert.equal(r.result, false);
    assert.match(r.errorMessage, /ShipFence: BLOCKED \(score 60\/100\)/);
    assert.match(r.errorMessage, /SHIP-7/);
    assert.doesNotMatch(r.errorMessage, /SQL injection|refund/);
    readOnlyAsAppFor('SHIP-1');
  });

  test('an issue never blocks its own transition, so an open blocker can be closed', async () => {
    site.gated['SHIP-7'] = { labels: ['security-critical', 'service:payments'], components: [], fixVersions: [{ name: 'v2.4.0' }] };
    site.issues = [SECURITY_BUG];
    assert.deepEqual(await transition('SHIP-7'), { result: true });
    // Every other issue in the release is still held back by it.
    assert.equal((await transition('SHIP-1')).result, false);
  });

  test('the panel and the MCP tool still count the issue itself: only the validator leaves it out', async () => {
    site.gated['SHIP-7'] = { labels: ['security-critical'], components: [], fixVersions: [{ name: 'v2.4.0' }] };
    site.issues = [SECURITY_BUG];
    const viaMcp = await evaluateReleaseGate({ issueKey: 'SHIP-7' }, DEV);
    assert.equal(viaMcp.verdict, 'BLOCK');
    assert.deepEqual(viaMcp.failedRules.map((f) => f.rule), ['NO_OPEN_BLOCKERS']);
  });

  test('a second open blocker still refuses: each open blocker holds the other back (documented limit)', async () => {
    site.gated['SHIP-7'] = { labels: ['security-critical'], components: [], fixVersions: [{ name: 'v2.4.0' }] };
    site.issues = [SECURITY_BUG, issue('SHIP-9', { labels: ['security-critical'] })];
    const r = await transition('SHIP-7');
    assert.equal(r.result, false);
    assert.match(r.errorMessage, /1 open blocker issue\(s\)/);
    assert.match(r.errorMessage, /SHIP-9/);
    assert.doesNotMatch(r.errorMessage, /SHIP-7/);
  });

  test('an incident never blocks its own transition, and another active incident still does', async () => {
    site.gated['OPS-3'] = { labels: [], components: [], fixVersions: [] };
    site.incidents = [issue('OPS-3', { priority: { name: 'Highest' } })];
    assert.deepEqual(await transition('OPS-3'), { result: true });
    site.incidents = [issue('OPS-3', { priority: { name: 'Highest' } }), issue('OPS-4', { priority: { name: 'Highest' } })];
    const r = await transition('OPS-3');
    assert.equal(r.result, false);
    assert.match(r.errorMessage, /OPS-4/);
    assert.doesNotMatch(r.errorMessage, /OPS-3/);
  });

  test('a source that cannot be read refuses the transition', async () => {
    site.confluenceDown = true;
    const r = await transition();
    assert.equal(r.result, false);
    assert.match(r.errorMessage, /Could not verify/);
  });

  test('a stale runbook only warns, so the transition goes through', async () => {
    site.pages = [page('Payments rollback runbook', daysAgo(90))];
    assert.deepEqual(await transition(), { result: true });
  });

  test('an audited override in the panel lets the blocked transition through; a new blocker refuses again', async () => {
    site.issues = [SECURITY_BUG];
    assert.equal((await transition()).result, false);
    const saved = await invokePanel('override', { approver: 'Dana Lee', reason: 'Hotfix approved by the release board', expiresHours: 4 });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    calls.length = 0;
    site.comments.length = 0;
    assert.deepEqual(await transition(), { result: true });
    readOnlyAsAppFor('SHIP-1');
    site.issues = [SECURITY_BUG, issue('SHIP-9', { labels: ['security-critical'] })];
    const again = await transition();
    assert.equal(again.result, false);
    assert.match(again.errorMessage, /SHIP-9/);
  });

  test('an issue the app cannot read refuses the transition', async () => {
    const r = await transition('SHIP-404');
    assert.equal(r.result, false);
    assert.match(r.errorMessage, /could not run the release gate/);
  });

  test('a platform failure refuses the transition with the general message and none of the error text', async () => {
    site.explode = 'network down: SECRET-HOST-DETAIL';
    const r = await transition();
    assert.equal(r.result, false);
    assert.equal(r.errorMessage, 'ShipFence could not run the release gate, so the transition is refused. Try again, or ask a Jira admin to check the app.');
  });
});

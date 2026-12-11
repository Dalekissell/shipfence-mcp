import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateGate } from '../src/policy/engine.js';
import { redactForCaller, evidenceIssueKeys } from '../src/policy/redact.js';

const NOW = '2026-12-10T12:00:00.000Z';
const gate = (over = {}) =>
  evaluateGate({
    target: 'SHIP-1',
    serviceName: 'payments',
    now: NOW,
    issues: [
      { key: 'SHIP-7', summary: 'SQLi in refund endpoint', labels: ['security-critical'], statusCategory: 'new', url: 'https://x/browse/SHIP-7' },
      { key: 'SEC-3', summary: 'Secret rotation overdue', priority: 'Highest', statusCategory: 'new', url: 'https://x/browse/SEC-3' },
    ],
    incidents: [{ key: 'OPS-9', summary: 'Card processor outage', severity: 'P1', services: ['payments'], statusCategory: 'new', url: 'https://x/browse/OPS-9' }],
    docs: [{ id: '55', title: 'Payments rollback runbook', lastUpdated: NOW, url: 'https://x/wiki/55' }],
    ...over,
  });
const SECRETS = ['SQLi', 'Secret rotation', 'Card processor', 'Payments rollback runbook'];

describe('redactForCaller', () => {
  test('lists the issue keys that need a visibility check, never the runbook id', () => {
    assert.deepEqual(evidenceIssueKeys(gate()), ['OPS-9', 'SEC-3', 'SHIP-7']);
  });

  test('nothing confirmed visible: keys, severities and links only', () => {
    const r = redactForCaller(gate(), { visibleIds: new Set() });
    const flat = JSON.stringify({ rules: r.rules, evidenceLinks: r.evidenceLinks });
    for (const secret of SECRETS) assert.ok(!flat.includes(secret), `leaked ${secret}`);
    assert.deepEqual(r.evidenceLinks.map((l) => l.label), ['SEC-3', 'SHIP-7', 'OPS-9 [P1]', 'Runbook page (0 day(s) old)']);
    assert.equal(r.evidenceLinks[0].url, 'https://x/browse/SEC-3');
    assert.equal(r.evidenceRedacted, true);
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.score, gate().score);
  });

  test('a summary is shown for exactly the issues confirmed visible', () => {
    const r = redactForCaller(gate(), { visibleIds: new Set(['SHIP-7', 'OPS-9']) });
    const flat = JSON.stringify({ rules: r.rules, evidenceLinks: r.evidenceLinks });
    assert.ok(flat.includes('SHIP-7: SQLi in refund endpoint'));
    assert.ok(flat.includes('Card processor outage'));
    assert.ok(!flat.includes('Secret rotation'));
    assert.equal(r.evidenceRedacted, true);
  });

  test('page titles are never returned, even if the page id is in the visible set', () => {
    const r = redactForCaller(gate(), { visibleIds: new Set(['SHIP-7', 'SEC-3', 'OPS-9', '55']) });
    assert.ok(!JSON.stringify(r.rules).includes('Payments rollback runbook'));
    assert.ok(!JSON.stringify(r.evidenceLinks).includes('Payments rollback runbook'));
  });

  test('issueTextRedacted is true only when an issue summary was withheld; a page title alone does not set it', () => {
    assert.equal(redactForCaller(gate(), { visibleIds: new Set() }).issueTextRedacted, true);
    assert.equal(redactForCaller(gate(), { visibleIds: new Set(['SHIP-7', 'OPS-9']) }).issueTextRedacted, true);
    const all = redactForCaller(gate(), { visibleIds: new Set(['SHIP-7', 'SEC-3', 'OPS-9']) });
    assert.equal(all.issueTextRedacted, false);
    assert.equal(all.evidenceRedacted, true); // the runbook title is still withheld
    assert.equal(redactForCaller(gate({ issues: [], incidents: [], docs: [] }), { visibleIds: new Set() }).issueTextRedacted, false);
  });

  test('evidenceRedacted is false when there was nothing to hide', () => {
    const r = redactForCaller(gate({ issues: [], incidents: [], docs: [] }), { visibleIds: new Set() });
    assert.equal(r.evidenceRedacted, false);
  });

  test('override reason is returned only when the gated issue itself is visible', () => {
    const issues = [{ key: 'SHIP-7', summary: 's', labels: ['security-critical'], statusCategory: 'new' }];
    const covers = [{ rule: 'NO_OPEN_BLOCKERS', code: 'OPEN_BLOCKERS', ids: ['SHIP-7'] }];
    const g = gate({
      incidents: [],
      issues,
      overrides: [{ id: 'o', target: 'SHIP-1', approver: 'Ana', recordedBy: 'acc-1', reason: 'Customer X contract deadline', createdAt: '2026-12-10T11:00:00.000Z', expiresAt: '2026-12-10T15:00:00.000Z', covers }],
    });
    assert.equal(g.verdictLabel, 'PASS (OVERRIDDEN)');
    const hidden = redactForCaller(g, { visibleIds: new Set(), targetVisible: false });
    assert.ok(!JSON.stringify(hidden).includes('Customer X'));
    assert.equal(hidden.override.recordedBy, null);
    assert.equal(hidden.override.approver, 'Ana');
    const shown = redactForCaller(g, { visibleIds: new Set(), targetVisible: true });
    assert.equal(shown.override.reason, 'Customer X contract deadline');
    assert.equal(shown.override.recordedBy, 'acc-1');
    assert.match(shown.rules.find((x) => x.rule === 'OVERRIDE_CHECK').message, /Customer X/);
  });

  test('window evidence is never an issue key and is never hidden', () => {
    const freeze = { id: 'ship-12', name: 'Holiday freeze', from: '2026-12-10T00:00:00.000Z', to: '2026-12-12T00:00:00.000Z' };
    const g = gate({ issues: [], incidents: [], docs: [], policy: { freezeWindows: [freeze], requireRollbackRunbook: false } });
    assert.equal(g.verdict, 'BLOCK');
    assert.deepEqual(evidenceIssueKeys(g), []);
    const r = redactForCaller(g, { visibleIds: new Set() });
    assert.equal(r.evidenceRedacted, false);
    assert.deepEqual(r.rules.find((x) => x.rule === 'CHANGE_FREEZE').evidence, [{ kind: 'window', id: 'ship-12', label: 'Holiday freeze (until 2026-12-12 00:00 UTC)', url: null }]);
  });

  test('with a freeze active, the keys to check are still only the issue keys', () => {
    const freeze = { id: 'holiday', name: 'Holiday freeze', from: '2026-12-10T00:00:00.000Z', to: '2026-12-12T00:00:00.000Z' };
    const g = gate({ policy: { freezeWindows: [freeze], maxUnfinishedIssues: 0 }, releaseTag: 'v1', issues: [{ key: 'SHIP-8', summary: 'Unfinished story', fixVersions: ['v1'], statusCategory: 'new' }] });
    assert.deepEqual(evidenceIssueKeys(g), ['OPS-9', 'SHIP-8']);
    const r = redactForCaller(g, { visibleIds: new Set(['holiday', '55']) });
    assert.ok(!JSON.stringify(r.rules).includes('Unfinished story'));
    assert.ok(JSON.stringify(r.rules).includes('Holiday freeze'));
    assert.equal(r.evidenceRedacted, true); // the issue summaries and the page title, not the window
  });

  test('evidence of an unknown kind is treated as hidden, even if its id is in the visible set', () => {
    const g = gate({ issues: [], incidents: [], docs: [] });
    g.rules[0].evidence = [{ kind: 'mystery', id: 'X-1', safeLabel: 'X-1', label: 'X-1: secret text', url: null }, { id: 'X-2', safeLabel: 'X-2', label: 'X-2: no kind at all', url: null }];
    assert.deepEqual(evidenceIssueKeys(g), []);
    const r = redactForCaller(g, { visibleIds: new Set(['X-1', 'X-2']) });
    assert.deepEqual(r.rules[0].evidence.map((e) => e.label), ['X-1', 'X-2']);
    assert.equal(r.evidenceRedacted, true);
  });

  test('canOverride passes through redaction unchanged', () => {
    assert.equal(redactForCaller(gate(), { visibleIds: new Set() }).canOverride, true);
    assert.equal(redactForCaller(gate({ sources: { jira: { ok: false } } }), { visibleIds: new Set() }).canOverride, false);
  });
});

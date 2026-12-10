import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateGate } from '../src/policy/engine.js';
import { redactForCaller } from '../src/policy/redact.js';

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

describe('redactForCaller', () => {
  test('unverified caller gets keys and links, never summaries or titles', () => {
    const r = redactForCaller(gate(), { projectKey: 'SHIP', verified: false });
    const flat = JSON.stringify({ rules: r.rules, evidenceLinks: r.evidenceLinks });
    for (const secret of ['SQLi', 'Secret rotation', 'Card processor', 'Payments rollback runbook']) {
      assert.ok(!flat.includes(secret), `leaked ${secret}`);
    }
    assert.deepEqual(r.evidenceLinks.map((l) => l.label), ['SEC-3', 'SHIP-7', 'OPS-9 [P1]', 'Runbook page (0 day(s) old)']);
    assert.equal(r.evidenceLinks[0].url, 'https://x/browse/SEC-3');
    assert.equal(r.evidenceRedacted, true);
    assert.equal(r.verdict, 'BLOCK');
  });

  test('verified caller sees summaries for the gated project only', () => {
    const r = redactForCaller(gate(), { projectKey: 'SHIP', verified: true });
    const flat = JSON.stringify({ rules: r.rules, evidenceLinks: r.evidenceLinks });
    assert.ok(flat.includes('SHIP-7: SQLi in refund endpoint'));
    for (const secret of ['Secret rotation', 'Card processor', 'Payments rollback runbook']) {
      assert.ok(!flat.includes(secret), `leaked ${secret}`);
    }
    assert.equal(r.evidenceRedacted, false);
  });

  test('project prefix must match exactly (SHIP does not unlock SHIPPING-1)', () => {
    const g = gate({ issues: [{ key: 'SHIPPING-1', summary: 'Other project', priority: 'Highest', statusCategory: 'new', url: 'u' }] });
    const r = redactForCaller(g, { projectKey: 'SHIP', verified: true });
    assert.equal(r.evidenceLinks[0].label, 'SHIPPING-1');
  });

  test('override reason is hidden from unverified callers', () => {
    const base = gate({ incidents: [], issues: [{ key: 'SHIP-7', summary: 's', labels: ['security-critical'], statusCategory: 'new' }] });
    const covers = [{ rule: 'NO_OPEN_BLOCKERS', code: 'OPEN_BLOCKERS', ids: ['SHIP-7'] }];
    const g = gate({
      incidents: [],
      issues: [{ key: 'SHIP-7', summary: 's', labels: ['security-critical'], statusCategory: 'new' }],
      overrides: [{ id: 'o', target: 'SHIP-1', approver: 'Ana', reason: 'Customer X contract deadline', createdAt: '2026-12-10T11:00:00.000Z', expiresAt: '2026-12-10T15:00:00.000Z', covers }],
    });
    assert.equal(base.verdict, 'BLOCK');
    assert.equal(g.verdictLabel, 'PASS (OVERRIDDEN)');
    const hidden = redactForCaller(g, { projectKey: 'SHIP', verified: false });
    assert.ok(!JSON.stringify(hidden).includes('Customer X'));
    assert.equal(hidden.override.approver, 'Ana');
    const shown = redactForCaller(g, { projectKey: 'SHIP', verified: true });
    assert.equal(shown.override.reason, 'Customer X contract deadline');
  });
});

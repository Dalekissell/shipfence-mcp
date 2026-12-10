import { test } from 'node:test';
import assert from 'node:assert/strict';
import { overrideAuditAdf } from '../src/policy/audit.js';

const o = { id: 'id1', target: 'SHIP-1', approver: 'Ana', reason: 'CAB approved hotfix', createdAt: '2026-12-10T12:00:00.000Z', expiresAt: '2026-12-10T16:00:00.000Z' };

test('audit comment is valid ADF with every audit field', () => {
  const adf = overrideAuditAdf(o, { recordedBy: 'acc-1', gate: { rawVerdict: 'BLOCK', score: 60, failedRules: [{ rule: 'NO_OPEN_BLOCKERS' }] } });
  assert.equal(adf.type, 'doc');
  assert.equal(adf.version, 1);
  const flat = JSON.stringify(adf);
  for (const v of ['id1', 'SHIP-1', 'Ana', 'CAB approved hotfix', o.createdAt, o.expiresAt, 'account acc-1', 'BLOCK (score 60)', 'NO_OPEN_BLOCKERS']) {
    assert.ok(flat.includes(v), `missing ${v}`);
  }
});

test('audit comment without gate snapshot or recorder still renders', () => {
  const flat = JSON.stringify(overrideAuditAdf(o));
  assert.ok(flat.includes('Recorded by'));
  assert.ok(!flat.includes('Gate at time'));
});

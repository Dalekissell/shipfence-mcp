import { test } from 'node:test';
import assert from 'node:assert/strict';
import { overrideAuditAdf } from '../src/policy/audit.js';

const o = {
  id: 'id1',
  target: 'SHIP-1',
  approver: 'Ana',
  reason: 'CAB approved hotfix',
  createdAt: '2026-12-10T12:00:00.000Z',
  expiresAt: '2026-12-10T16:00:00.000Z',
  covers: [{ rule: 'NO_OPEN_BLOCKERS', code: 'OPEN_BLOCKERS', ids: ['SHIP-7'] }, { rule: 'RUNBOOK_FRESHNESS', code: 'NO_RUNBOOK', ids: [] }],
};

test('audit comment is valid ADF with every audit field and what it covers', () => {
  const adf = overrideAuditAdf(o, { recordedBy: 'acc-1', gate: { rawVerdict: 'BLOCK', score: 20 } });
  assert.equal(adf.type, 'doc');
  assert.equal(adf.version, 1);
  const flat = JSON.stringify(adf);
  for (const v of ['id1', 'SHIP-1', 'Ana', 'CAB approved hotfix', o.createdAt, o.expiresAt, 'BLOCK (score 20)', 'NO_OPEN_BLOCKERS (OPEN_BLOCKERS): SHIP-7', 'RUNBOOK_FRESHNESS (NO_RUNBOOK)']) {
    assert.ok(flat.includes(v), `missing ${v}`);
  }
});

test('the recorder is a real user mention, not free text', () => {
  const flat = JSON.stringify(overrideAuditAdf(o, { recordedBy: 'acc-1' }));
  assert.ok(flat.includes('{"type":"mention","attrs":{"id":"acc-1"}}'));
});

test('audit comment without gate snapshot or recorder still renders', () => {
  const flat = JSON.stringify(overrideAuditAdf({ ...o, covers: undefined }));
  assert.ok(flat.includes('Recorded by'));
  assert.ok(flat.includes('unknown'));
  assert.ok(!flat.includes('Gate at time'));
});

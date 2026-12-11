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

// Every piece of text in the comment, in order, as a person reads it in Jira.
const textOf = (node) => (node.type === 'text' ? node.text : (node.content || []).map(textOf).join(''));

test('the comment opens with the product name, Janus, and never carries the old one', () => {
  const old = new RegExp(['ship', 'fence'].join(''), 'i');
  for (const adf of [overrideAuditAdf(o, { recordedBy: 'acc-1', gate: { rawVerdict: 'BLOCK', score: 20 }, receipt: 'ab'.repeat(32) }), overrideAuditAdf({ ...o, covers: undefined })]) {
    const opening = adf.content[0];
    assert.equal(opening.type, 'panel');
    assert.deepEqual(opening.content[0].content[0], { type: 'text', text: 'Janus gate override recorded. ', marks: [{ type: 'strong' }] });
    assert.ok(textOf(adf).startsWith('Janus gate override recorded. This is a time-boxed, audited exception.'), textOf(adf));
    assert.ok(textOf(adf).includes('Janus gate override recorded.'));
    assert.doesNotMatch(JSON.stringify(adf), old);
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

test('the receipt of the gate run is cited as the fingerprint of the stored gate record, and claims no more', () => {
  const receipt = 'ab'.repeat(32);
  const flat = JSON.stringify(overrideAuditAdf(o, { recordedBy: 'acc-1', gate: { rawVerdict: 'BLOCK', score: 20 }, receipt }));
  assert.ok(flat.includes(`"text":"Gate receipt: "`));
  assert.ok(flat.includes(`${receipt} (fingerprint of the stored gate record)`));
  // The comment stays in Jira for good, so it says only what is true today: no lookup exists yet.
  assert.ok(!/cryptographic|proof|signed|verifiable|verif/i.test(flat));
});

test('with no stored record the comment says no receipt was kept, and never invents one', () => {
  for (const receipt of [undefined, null, '']) {
    const flat = JSON.stringify(overrideAuditAdf(o, { recordedBy: 'acc-1', gate: { rawVerdict: 'BLOCK', score: 20 }, receipt }));
    assert.ok(flat.includes('Gate receipt: '));
    assert.ok(flat.includes('none kept for this run'));
    assert.ok(!flat.includes('fingerprint of the stored gate record'));
  }
});

test('the receipt line belongs to the gate snapshot: no snapshot, no line', () => {
  assert.ok(!JSON.stringify(overrideAuditAdf(o, { receipt: 'ab'.repeat(32) })).includes('Gate receipt'));
});

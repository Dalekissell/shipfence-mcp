// Unit tests of the workflow validator and its message builder. The gate run is injected,
// so no Forge service is touched. The run against the fake site lives in gate.test.js.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { makeValidator, GATE_BUDGET_MS } from '../src/workflow/validator.js';
import { blockedTransitionMessage, refusedTransitionMessage, TRANSITION_MESSAGE_LIMIT } from '../src/policy/remedy.js';

const ARGS = { issue: { id: '10001', key: 'SHIP-1' }, user: { accountId: 'acc-dev' }, transition: { from: { id: '1' }, to: { id: '2' } } };
const blockedGate = (over = {}) => ({
  verdict: 'BLOCK',
  score: 60,
  rules: [
    { rule: 'NO_OPEN_BLOCKERS', status: 'BLOCK', code: 'OPEN_BLOCKERS', message: '1 open blocker issue(s); policy allows 0.', evidence: [{ id: 'SHIP-7', safeLabel: 'SHIP-7', label: 'SHIP-7: MARKER-SUMMARY' }] },
    { rule: 'RUNBOOK_FRESHNESS', status: 'PASS', code: 'OK', message: 'Runbook found, 2 day(s) old.', evidence: [{ id: 'p1', safeLabel: 'Runbook page (2 day(s) old)', label: 'MARKER-TITLE (2 day(s) old)' }] },
  ],
  ...over,
});
const validatorFor = (gate) => makeValidator({ run: async () => gate });

describe('workflow validator', () => {
  test('BLOCK refuses the transition and says why', async () => {
    const r = await validatorFor(blockedGate())(ARGS);
    assert.equal(r.result, false);
    assert.match(r.errorMessage, /^ShipFence: BLOCKED \(score 60\/100\)\./);
    assert.match(r.errorMessage, /No open blockers: 1 open blocker issue\(s\); policy allows 0\. \(SHIP-7\)/);
    assert.match(r.errorMessage, /Open the ShipFence panel on this issue/);
  });

  test('WARN, PASS and an overridden PASS let the transition through', async () => {
    assert.deepEqual(await validatorFor({ verdict: 'WARN', rules: [] })(ARGS), { result: true });
    assert.deepEqual(await validatorFor({ verdict: 'PASS', rules: [] })(ARGS), { result: true });
    assert.deepEqual(await validatorFor({ verdict: 'PASS', rawVerdict: 'BLOCK', override: { id: 'o1' }, rules: [] })(ARGS), { result: true });
  });

  test('a gate that throws refuses, and the handler does not throw', async () => {
    const validate = makeValidator({ run: async () => { throw new Error('jira down: SECRET-DETAIL'); } });
    const r = await validate(ARGS);
    assert.deepEqual(r, { result: false, errorMessage: refusedTransitionMessage('ERROR') });
    assert.doesNotMatch(r.errorMessage, /SECRET-DETAIL/);
  });

  test('a gate that rejects with something that is not an Error still refuses', async () => {
    for (const thrown of [undefined, null, 'boom', 0, { code: 'INVALID_INPUT' }]) {
      const validate = makeValidator({ run: () => Promise.reject(thrown) });
      assert.deepEqual(await validate(ARGS), { result: false, errorMessage: refusedTransitionMessage('ERROR') }, String(thrown));
    }
  });

  test('a run that throws synchronously still refuses', async () => {
    const validate = makeValidator({ run: () => { throw new Error('sync'); } });
    assert.equal((await validate(ARGS)).result, false);
  });

  test('an answer that is not a verdict is not a pass', async () => {
    for (const gate of [undefined, null, {}, [], 'PASS', { verdict: 'pass' }, { verdict: 'OK' }, { verdict: 'BLOCK ' }, { verdict: ' PASS' }, { verdict: ['PASS'] }, { verdict: new String('PASS') }, { verdict: true }, { error: 'FORBIDDEN' }]) {
      assert.deepEqual(await validatorFor(gate)(ARGS), { result: false, errorMessage: refusedTransitionMessage('ERROR') }, JSON.stringify(gate));
    }
  });

  test('a missing or malformed issue key refuses without running the gate', async () => {
    let ran = 0;
    const validate = makeValidator({ run: async () => { ran += 1; return { verdict: 'PASS' }; } });
    for (const args of [undefined, null, {}, { issue: {} }, { issue: { key: '' } }, { issue: { key: 42 } }, { issue: { key: 'SHIP' } }, { issue: { key: 'SHIP-1 OR 1=1' } }, { issue: { key: 'ship-1' } }]) {
      assert.deepEqual(await validate(args), { result: false, errorMessage: refusedTransitionMessage('NO_ISSUE') }, JSON.stringify(args));
    }
    assert.equal(ran, 0);
  });

  test('issue key boundaries: the same pattern as the gate inputs', async () => {
    const validate = makeValidator({ run: async () => ({ verdict: 'PASS' }) });
    for (const key of ['SHIP-0', 'SHIP-01', 'SHIP-1234567890', 'S-1', 'ABCDEFGHIJK-1', 'xSHIP-1', 'SHIP-1\n', ' SHIP-1', 'SHIP-1 ', 'SHIP--1', '1SHIP-1']) {
      assert.deepEqual(await validate({ issue: { key } }), { result: false, errorMessage: refusedTransitionMessage('NO_ISSUE') }, JSON.stringify(key));
    }
    for (const key of ['AB-1', 'ABCDEFGHIJ-1', 'SHIP-123456789', 'A1_B-7']) {
      assert.deepEqual(await validate({ issue: { key } }), { result: true }, key);
    }
  });

  test('a gate slower than the budget refuses, at the budget it was given', { timeout: 2000 }, async () => {
    let finish;
    const slow = new Promise((resolve) => { finish = resolve; });
    const validate = makeValidator({ run: () => slow, budgetMs: 20 });
    const started = Date.now();
    assert.deepEqual(await validate(ARGS), { result: false, errorMessage: refusedTransitionMessage('TIMEOUT') });
    assert.ok(Date.now() - started < 1000, 'the injected budget was not used');
    finish({ verdict: 'PASS' });
  });

  test('a gate that fails after the budget ran out leaves no unhandled rejection', { timeout: 2000 }, async () => {
    const unhandled = [];
    const onUnhandled = (e) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      let fail;
      const late = new Promise((_, reject) => { fail = reject; });
      const validate = makeValidator({ run: () => late, budgetMs: 10 });
      assert.equal((await validate(ARGS)).result, false);
      fail(new Error('late failure'));
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('a gate inside the budget is used, and the default budget is 15 seconds', async () => {
    const validate = makeValidator({ run: () => new Promise((resolve) => setTimeout(() => resolve({ verdict: 'PASS' }), 5)), budgetMs: 500 });
    assert.deepEqual(await validate(ARGS), { result: true });
    assert.equal(GATE_BUDGET_MS, 15000);
  });

  test('only the issue key reaches the gate: user, configuration and changed fields are ignored', async () => {
    const seen = [];
    const validate = makeValidator({ run: async (...a) => { seen.push(a); return { verdict: 'PASS' }; } });
    await validate({ ...ARGS, user: { accountId: 'acc-admin' }, configuration: { allow: true, verdict: 'PASS' }, modifiedFields: { labels: null } });
    assert.deepEqual(seen, [['SHIP-1']]);
  });
});

describe('transition messages', () => {
  test('no summary or page title can reach the message', () => {
    const m = blockedTransitionMessage(blockedGate());
    assert.doesNotMatch(m, /MARKER/);
  });

  test('every blocking rule is named; passing and warning rules are not', () => {
    const m = blockedTransitionMessage(blockedGate({
      rules: [
        { rule: 'NO_OPEN_BLOCKERS', status: 'BLOCK', message: '2 open blocker issue(s); policy allows 0.', evidence: [{ safeLabel: 'SHIP-7' }, { safeLabel: 'SHIP-9' }] },
        { rule: 'NO_ACTIVE_INCIDENTS', status: 'WARN', message: '1 active P2 incident(s).', evidence: [{ safeLabel: 'OPS-3' }] },
        { rule: 'RUNBOOK_FRESHNESS', status: 'BLOCK', message: 'No rollback runbook found in Confluence.', evidence: [] },
      ],
    }));
    assert.match(m, /No open blockers: 2 open blocker issue\(s\); policy allows 0\. \(SHIP-7, SHIP-9\)/);
    assert.match(m, /Rollback runbook fresh: No rollback runbook found in Confluence\./);
    assert.doesNotMatch(m, /OPS-3|P2/);
  });

  test('long key lists are cut to three with a count', () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ safeLabel: `SHIP-${i + 1}` }));
    const m = blockedTransitionMessage(blockedGate({ rules: [{ rule: 'NO_OPEN_BLOCKERS', status: 'BLOCK', message: '40 open blocker issue(s); policy allows 0.', evidence: many }] }));
    assert.match(m, /\(SHIP-1, SHIP-2, SHIP-3 and 37 more\)/);
    assert.doesNotMatch(m, /SHIP-4\b/);
  });

  test('the message never exceeds 400 characters, keeps whole reasons and always ends with the pointer to the panel', () => {
    assert.equal(TRANSITION_MESSAGE_LIMIT, 400);
    const pointer = /Open the ShipFence panel on this issue for the evidence\.$/;
    for (const count of [1, 2, 3, 4, 5, 8, 30]) {
      const rules = Array.from({ length: count }, (_, i) => ({ rule: `RULE_${i}`, status: 'BLOCK', message: `${'x'.repeat(70)} end${i}.`, evidence: [{ safeLabel: `SHIP-${1000 + i}` }] }));
      const m = blockedTransitionMessage(blockedGate({ rules }));
      assert.ok(m.length <= TRANSITION_MESSAGE_LIMIT, `${count} rules gave ${m.length} characters`);
      assert.match(m, pointer);
      assert.match(m, /^ShipFence: BLOCKED \(score 60\/100\)\. /);
      const shown = (m.match(/end\d+\. \(SHIP-\d+\)/g) || []).length;
      const hidden = Number((m.match(/And (\d+) more failing rule\(s\)\./) || [0, 0])[1]);
      assert.equal(shown + hidden, count, `${count} rules: ${shown} shown, ${hidden} counted`);
      assert.doesNotMatch(m, /\.\.\./);
    }
  });

  test('three real rules blocking at once fit whole', () => {
    const m = blockedTransitionMessage(blockedGate({
      rules: [
        { rule: 'NO_OPEN_BLOCKERS', status: 'BLOCK', message: '12 open blocker issue(s); policy allows 0.', evidence: Array.from({ length: 12 }, (_, i) => ({ safeLabel: `PAYMENTS-${100 + i}` })) },
        { rule: 'NO_ACTIVE_INCIDENTS', status: 'BLOCK', message: '2 active P1 incident(s) for service payments-api.', evidence: [{ safeLabel: 'OPS-311 [P1]' }, { safeLabel: 'OPS-312 [P1]' }] },
        { rule: 'RUNBOOK_FRESHNESS', status: 'BLOCK', message: 'No rollback runbook found in Confluence.', evidence: [] },
      ],
    }));
    assert.ok(m.length <= TRANSITION_MESSAGE_LIMIT, String(m.length));
    assert.match(m, /No open blockers: .* No active incidents: .* Rollback runbook fresh: .* Open the ShipFence panel/);
    assert.doesNotMatch(m, /more failing rule/);
  });

  test('one reason too long to fit is counted, not cut', () => {
    const m = blockedTransitionMessage(blockedGate({ rules: [{ rule: 'NO_OPEN_BLOCKERS', status: 'BLOCK', message: 'y'.repeat(500), evidence: [] }] }));
    assert.equal(m, 'ShipFence: BLOCKED (score 60/100). And 1 more failing rule(s). Open the ShipFence panel on this issue for the evidence.');
  });

  test('evidence without a safe label is left out, and odd rule ids are shown as text', () => {
    const m = blockedTransitionMessage(blockedGate({
      rules: [
        { rule: 'NO_OPEN_BLOCKERS', status: 'BLOCK', message: '1 open.', evidence: [{ id: 'SHIP-7', label: 'SHIP-7: MARKER-SUMMARY' }, null, { safeLabel: '' }, { safeLabel: 7 }] },
        { rule: 'constructor', status: 'BLOCK', message: 'odd.', evidence: [] },
        { rule: '__proto__', status: 'BLOCK', message: 'odder.', evidence: [] },
      ],
    }));
    assert.doesNotMatch(m, /MARKER|\(\)|function|\[object/);
    assert.match(m, /No open blockers: 1 open\. constructor: odd\. __proto__: odder\./);
  });

  test('a result with no rules or score still gives a plain message', () => {
    assert.equal(blockedTransitionMessage({ verdict: 'BLOCK' }), 'ShipFence: BLOCKED. Open the ShipFence panel on this issue for the evidence.');
    assert.equal(blockedTransitionMessage(undefined), 'ShipFence: BLOCKED. Open the ShipFence panel on this issue for the evidence.');
  });

  test('unknown refusal reasons fall back to the general message', () => {
    assert.equal(refusedTransitionMessage('NOPE'), refusedTransitionMessage('ERROR'));
    assert.notEqual(refusedTransitionMessage('TIMEOUT'), refusedTransitionMessage('ERROR'));
    assert.notEqual(refusedTransitionMessage('NO_ISSUE'), refusedTransitionMessage('ERROR'));
  });
});

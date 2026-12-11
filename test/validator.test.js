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
    assert.match(r.errorMessage, /release gate panel/);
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

  test('a run that throws synchronously still refuses', async () => {
    const validate = makeValidator({ run: () => { throw new Error('sync'); } });
    assert.equal((await validate(ARGS)).result, false);
  });

  test('an answer that is not a verdict is not a pass', async () => {
    for (const gate of [undefined, null, {}, { verdict: 'pass' }, { verdict: 'OK' }, { error: 'FORBIDDEN' }]) {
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

  test('a gate slower than the budget refuses', async () => {
    let finish;
    const slow = new Promise((resolve) => { finish = resolve; });
    const validate = makeValidator({ run: () => slow, budgetMs: 20 });
    assert.deepEqual(await validate(ARGS), { result: false, errorMessage: refusedTransitionMessage('TIMEOUT') });
    finish({ verdict: 'PASS' });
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

  test('long key lists are cut to five with a count, and the message never exceeds the limit', () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ safeLabel: `SHIP-${i + 1}` }));
    const m = blockedTransitionMessage(blockedGate({ rules: [{ rule: 'NO_OPEN_BLOCKERS', status: 'BLOCK', message: '40 open blocker issue(s); policy allows 0.', evidence: many }] }));
    assert.match(m, /\(SHIP-1, SHIP-2, SHIP-3, SHIP-4, SHIP-5 and 35 more\)/);
    const rules = Array.from({ length: 30 }, (_, i) => ({ rule: `CUSTOM_RULE_WITH_A_LONG_NAME_${i}`, status: 'BLOCK', message: 'x'.repeat(60), evidence: [] }));
    const long = blockedTransitionMessage(blockedGate({ rules }));
    assert.ok(long.length <= TRANSITION_MESSAGE_LIMIT, String(long.length));
    assert.match(long, /\.\.\.$/);
    assert.equal(TRANSITION_MESSAGE_LIMIT, 400);
  });

  test('a result with no rules or score still gives a plain message', () => {
    assert.equal(blockedTransitionMessage({ verdict: 'BLOCK' }), 'ShipFence: BLOCKED. Open the ShipFence release gate panel on this issue for the evidence.');
    assert.equal(blockedTransitionMessage(undefined), 'ShipFence: BLOCKED. Open the ShipFence release gate panel on this issue for the evidence.');
  });

  test('unknown refusal reasons fall back to the general message', () => {
    assert.equal(refusedTransitionMessage('NOPE'), refusedTransitionMessage('ERROR'));
    assert.notEqual(refusedTransitionMessage('TIMEOUT'), refusedTransitionMessage('ERROR'));
    assert.notEqual(refusedTransitionMessage('NO_ISSUE'), refusedTransitionMessage('ERROR'));
  });
});

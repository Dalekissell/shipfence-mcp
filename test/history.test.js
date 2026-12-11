// Gate history against a fake key-value store: what is written, what is pruned, what a
// failure does. The safety properties are that a history failure never changes a verdict and
// that a receipt is never returned unless its record is stored.
import { test, describe, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// Failures are injected on purpose here; their one-line warnings would drown the report.
const warned = mock.method(console, 'warn', () => {});

const store = new Map();
const faults = { read: false, write: false, prune: false, get: false, refuse: null, hang: null };
const ops = { queries: 0, transactions: 0, batchDeletes: 0 };
const clone = (v) => (v === undefined ? v : structuredClone(v));
mock.module('@forge/kvs', {
  namedExports: {
    WhereConditions: { beginsWith: (v) => ({ beginsWith: v }) },
    kvs: {
      get: async (k) => {
        if (faults.get) throw new Error('storage down: get');
        return clone(store.get(k));
      },
      set: async (k, v) => {
        store.set(k, clone(v));
      },
      delete: async (k) => {
        store.delete(k);
      },
      batchDelete: async (items) => {
        ops.batchDeletes += 1;
        if (faults.prune) throw new Error('storage down: batchDelete');
        assert.ok(items.length <= 25, 'a batch holds at most 25 keys');
        // Like the real store: a key it could not delete is reported, not thrown.
        const failedKeys = items.filter(({ key }) => faults.refuse && faults.refuse(key)).map(({ key }) => ({ key, error: { code: 'INTERNAL', message: 'x' } }));
        const refused = new Set(failedKeys.map((f) => f.key));
        const successfulKeys = items.filter(({ key }) => !refused.has(key));
        for (const { key } of successfulKeys) store.delete(key);
        return { successfulKeys, failedKeys };
      },
      // All or nothing, like the real transaction.
      transact: () => {
        const sets = [];
        const t = {
          set: (k, v) => (sets.push([k, clone(v)]), t),
          execute: async () => {
            ops.transactions += 1;
            if (faults.write) throw new Error('storage down: transaction');
            for (const [k, v] of sets) store.set(k, v);
          },
        };
        return t;
      },
      // Pages of 100 in key order, like the real store.
      query: () => {
        let prefix = '';
        let from = 0;
        const q = {
          where: (_f, c) => ((prefix = c.beginsWith), q),
          limit: () => q,
          cursor: (c) => ((from = Number(c)), q),
          getMany: async () => {
            ops.queries += 1;
            if (faults.hang) await faults.hang; // a store that is slow to answer
            if (faults.read) throw new Error('storage down: query');
            const all = [...store.entries()].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1));
            return {
              results: all.slice(from, from + 100).map(([key, value]) => ({ key, value: clone(value) })),
              nextCursor: from + 100 < all.length ? String(from + 100) : undefined,
            };
          },
        };
        return q;
      },
    },
  },
});
mock.module('@forge/api', { defaultExport: {}, namedExports: { route: (await import('@forge/api')).route } });

const { recordRun, pinRun, loadHistory, safePolicyHash, runPrefix, RUN_PREFIX, RECEIPT_PREFIX, MAX_RUNS_PER_TARGET, MAX_INPUT_BYTES, RECORD_BUDGET_MS, NOT_RECORDED, VIA } = await import('../src/lib/history.js');
const { evaluateAndRecord } = await import('../src/lib/gate.js');
const { evaluateGate } = await import('../src/policy/engine.js');
const { fingerprint, reproduce, policyHash, projectInputs, FINGERPRINT } = await import('../src/policy/receipt.js');
const { V1_SITUATIONS } = await import('./fixtures/v1-situations.js');

const T0 = Date.parse('2026-12-10T12:00:00.000Z');
const at = (minutes) => new Date(T0 + minutes * 60000).toISOString();
const SCOPE = { projectKey: 'SHIP', issueKey: 'SHIP-1', releaseTag: null, serviceName: 'payments' };
const blocker = (n) => ({ key: `SHIP-${n}`, summary: `MARKER-SUMMARY ${n}`, priority: 'Highest', labels: [], fixVersions: [], statusCategory: 'new', url: `https://x/browse/SHIP-${n}` });
const DOC = { id: '9001', title: 'MARKER-TITLE runbook', lastUpdated: at(-60 * 48), url: 'https://x/wiki/9001' };
const engineInput = (over = {}) => ({ target: 'SHIP-1', serviceName: 'payments', gatedIssueKey: 'SHIP-1', now: at(0), issues: [], incidents: [], docs: [DOC], overrides: [], sources: {}, ...over });
const scopeFor = (target) => (target === 'SHIP-1' ? SCOPE : { projectKey: 'SHIP', issueKey: null, releaseTag: target.split(':')[2] ?? null, serviceName: null });
const record = (over = {}, via = 'panel') => {
  const input = engineInput(over);
  return recordRun({ result: evaluateGate(input), scope: scopeFor(input.target), input, via });
};
const runs = () => [...store.entries()].filter(([k]) => k.startsWith(RUN_PREFIX));
const receipts = () => [...store.entries()].filter(([k]) => k.startsWith(RECEIPT_PREFIX));
const runFor = (receipt) => store.get(store.get(`${RECEIPT_PREFIX}${receipt}`)?.runKey);
// A different state per n: n open blockers.
const stateN = (n, minute) => ({ issues: Array.from({ length: n }, (_, i) => blocker(i + 100)), now: at(minute) });

beforeEach(() => {
  store.clear();
  Object.assign(faults, { read: false, write: false, prune: false, get: false, refuse: null, hang: null });
  Object.assign(ops, { queries: 0, transactions: 0, batchDeletes: 0 });
  mock.timers.reset();
});

describe('a state-change log, not a run log', () => {
  test('the first run writes one record and one index key, and returns its fingerprint', async () => {
    const r = await record();
    assert.match(r.receipt, FINGERPRINT);
    assert.equal(r.stateSince, at(0));
    assert.equal(r.warning, null);
    assert.equal(r.policyHash, policyHash({}));
    assert.equal(store.size, 2);
    const [[key, value]] = runs();
    // <prefix>:<32 hex of the exact target>:<inverted time>:<start of the fingerprint>
    assert.match(key, new RegExp(`^gate-run:v1:[0-9a-f]{32}:\\d{13}:${r.receipt.slice(0, 16)}$`));
    assert.ok(key.startsWith(runPrefix('SHIP-1')));
    assert.ok(!key.includes('SHIP-1')); // the target is in the record, not spelled out in the key
    assert.deepEqual(store.get(`${RECEIPT_PREFIX}${r.receipt}`), { target: 'SHIP-1', runKey: key, at: at(0) });
    assert.equal(value.fingerprint, r.receipt);
    assert.equal(fingerprint(value), r.receipt);
    assert.equal(value.via, 'panel');
    assert.equal(value.pinned, false);
    assert.deepEqual(Object.keys(value).sort(), ['at', 'engine', 'fingerprint', 'inputs', 'inputsHash', 'overrideId', 'pinned', 'policy', 'policyHash', 'rawVerdict', 'rules', 'scope', 'score', 'seq', 'stateHash', 'target', 'v', 'verdict', 'verdictLabel', 'via']);
    assert.equal(reproduce(value), true);
  });

  test('the same state again writes nothing and returns the first receipt', async () => {
    const first = await record();
    const again = await record({ now: at(5) }, 'mcp');
    assert.equal(again.receipt, first.receipt);
    assert.equal(again.stateSince, at(0));
    assert.equal(store.size, 2);
    assert.equal(ops.transactions, 1);
    assert.equal(runs()[0][1].via, 'panel'); // who saw the state first
  });

  test('one evaluation costs one read; an unchanged state costs no write', async () => {
    await record();
    Object.assign(ops, { queries: 0, transactions: 0, batchDeletes: 0 });
    await record({ now: at(1) });
    assert.deepEqual(ops, { queries: 1, transactions: 0, batchDeletes: 0 });
  });

  test('a changed state writes a new record and index key; changing back writes a third', async () => {
    const clean = await record();
    const blocked = await record(stateN(1, 1));
    assert.notEqual(blocked.receipt, clean.receipt);
    assert.equal(blocked.stateSince, at(1));
    assert.equal(runs().length, 2);
    assert.equal(receipts().length, 2);
    const back = await record({ now: at(2) });
    assert.notEqual(back.receipt, clean.receipt);
    assert.equal(back.stateSince, at(2));
    assert.equal(runs().length, 3);
  });

  test('the newest record is the one written last, whatever order the store lists keys in', async () => {
    await record();
    await record(stateN(1, 1));
    const again = await record({ ...stateN(1, 2) });
    assert.equal(again.stateSince, at(1));
    assert.equal(runs().length, 2);
    assert.deepEqual(runs().map(([, v]) => v.seq).sort(), [1, 2]);
  });

  test('state changes within one millisecond keep the order they were written in', async () => {
    const receiptsInOrder = [];
    for (let n = 0; n < 12; n += 1) receiptsInOrder.push((await record(stateN(n, 0))).receipt); // the same instant every time
    assert.equal(new Set(receiptsInOrder).size, 12);
    assert.deepEqual((await loadHistory('SHIP-1')).runs.map((r) => r.receipt), [...receiptsInOrder].reverse());
    // The last state written is the current one: asking again writes nothing.
    const again = await record(stateN(11, 0));
    assert.equal(again.receipt, receiptsInOrder[11]);
    assert.equal(runs().length, 12);
  });

  test('a clock that steps back does not make an older state current again', async () => {
    await record(stateN(0, 100));
    const blocked = await record(stateN(1, 0)); // written later, with an earlier time
    const again = await record(stateN(1, 1));
    assert.equal(again.receipt, blocked.receipt);
    assert.equal(runs().length, 2);
    assert.deepEqual((await loadHistory('SHIP-1')).runs.map((r) => r.verdict), ['BLOCK', 'PASS']);
  });
});

describe('what is stored', () => {
  test('no summary, page title, account id, approver or reason, in the record or the index', async () => {
    const override = { id: 'o-1', target: 'SHIP-1', approver: 'MARKER-APPROVER', reason: 'MARKER-REASON approved', recordedBy: 'MARKER-ACCOUNT', createdAt: at(-5), expiresAt: at(60), covers: [{ rule: 'NO_OPEN_BLOCKERS', code: 'OPEN_BLOCKERS', ids: ['SHIP-100'] }] };
    const r = await record({ ...stateN(1, 0), overrides: [override], incidents: [{ key: 'OPS-1', summary: 'MARKER-SUMMARY outage', priority: 'Low', labels: [], services: [], statusCategory: 'new' }] });
    const value = runFor(r.receipt);
    assert.equal(value.verdictLabel, 'PASS (OVERRIDDEN)');
    assert.equal(value.overrideId, 'o-1');
    const serialised = JSON.stringify([...store.entries()]);
    assert.doesNotMatch(serialised, /MARKER-/);
    assert.doesNotMatch(serialised, /https?:/);
    assert.ok(serialised.includes('SHIP-100') && serialised.includes('9001'));
  });

  test('inputs over the size guard are left out and flagged; the receipt still covers them', async () => {
    const many = Array.from({ length: 900 }, (_, i) => ({ key: `SHIP-${i + 1000}`, summary: 's', priority: 'Low', labels: ['a-label-of-some-length', 'another-label'], fixVersions: ['v2.4.0'], statusCategory: 'new' }));
    const big = await record({ issues: many });
    const value = runFor(big.receipt);
    assert.equal(value.inputs, null);
    assert.equal(value.inputsOmitted, true);
    assert.equal(reproduce(value), 'inputs-not-stored');
    assert.equal(fingerprint(value), big.receipt);
    assert.ok(JSON.stringify(value).length < MAX_INPUT_BYTES);
    // One issue fewer is a different receipt, so the omitted inputs are still hashed.
    store.clear();
    const smaller = await record({ issues: many.slice(1) });
    assert.notEqual(runFor(smaller.receipt).inputsHash, value.inputsHash);
    // A small run keeps its inputs and is not flagged.
    store.clear();
    const small = runFor((await record({ now: at(9) })).receipt);
    assert.ok(small.inputs !== null && !('inputsOmitted' in small));
  });
});

describe('the size guard on stored inputs', () => {
  // One issue whose label is padded until the stored inputs are exactly the wanted size.
  const inputOfSize = (bytes) => {
    const make = (pad) => engineInput({ issues: [{ key: 'SHIP-500', summary: 's', priority: 'Low', labels: ['x'.repeat(pad)], fixVersions: [], statusCategory: 'new' }] });
    const sizeOf = (input) => Buffer.byteLength(JSON.stringify(projectInputs(input)), 'utf8');
    const input = make(bytes - sizeOf(make(0)));
    assert.equal(sizeOf(input), bytes);
    return input;
  };
  const stored = async (bytes) => {
    store.clear();
    const input = inputOfSize(bytes);
    const r = await recordRun({ result: evaluateGate(input), scope: SCOPE, input, via: 'panel' });
    return runFor(r.receipt);
  };

  test('under 64 KiB is kept; 64 KiB and over is left out and flagged', async () => {
    assert.equal(MAX_INPUT_BYTES, 65536);
    const under = await stored(MAX_INPUT_BYTES - 1);
    assert.ok(under.inputs !== null && !('inputsOmitted' in under));
    assert.equal(reproduce(under), true);
    for (const bytes of [MAX_INPUT_BYTES, MAX_INPUT_BYTES + 1]) {
      const over = await stored(bytes);
      assert.deepEqual([over.inputs, over.inputsOmitted], [null, true], String(bytes));
      assert.equal(reproduce(over), 'inputs-not-stored');
    }
  });
});

describe('storage per target is capped', () => {
  test('pinned records count toward the newest 50; only a pinned record older than those is extra', async () => {
    const all = [];
    for (let n = 0; n < 60; n += 1) {
      all.push(await record(stateN(n % 7, n)));
      // Two old records and one recent one are pinned, as an override comment would.
      if (n === 1) await pinRun('SHIP-1', all[0].receipt);
      if (n === 2) await pinRun('SHIP-1', all[1].receipt);
      if (n === 57) await pinRun('SHIP-1', all[57].receipt);
    }
    assert.equal(runs().length, 52); // the newest 50, and the two pinned ones older than them
    assert.equal(receipts().length, 52);
    const kept = new Set(runs().map(([, v]) => v.fingerprint));
    assert.deepEqual(all.map((r, n) => (kept.has(r.receipt) ? n : null)).filter((n) => n !== null), [0, 1, ...Array.from({ length: 50 }, (_, n) => n + 10)]);
    assert.deepEqual(runs().filter(([, v]) => v.pinned).map(([, v]) => v.seq).sort((x, y) => x - y), [1, 2, 58]);
  });

  test('the 51st state prunes the oldest record and its index key', async () => {
    const all = [];
    for (let n = 0; n < MAX_RUNS_PER_TARGET; n += 1) all.push(await record(stateN(n, n)));
    assert.equal(runs().length, 50);
    assert.equal(receipts().length, 50);
    const next = await record(stateN(50, 50));
    assert.equal(runs().length, 50);
    assert.equal(receipts().length, 50);
    assert.equal(runFor(all[0].receipt), undefined);
    assert.equal(store.has(`${RECEIPT_PREFIX}${all[0].receipt}`), false);
    assert.ok(runFor(all[1].receipt));
    assert.ok(runFor(next.receipt));
  });

  test('however many states a target goes through, 50 records and 50 index keys remain', async () => {
    for (let n = 0; n < 130; n += 1) await record(stateN(n % 7, n));
    assert.equal(runs().length, 50);
    assert.equal(receipts().length, 50);
    for (const [, value] of runs()) assert.ok(store.has(`${RECEIPT_PREFIX}${value.fingerprint}`));
  });

  test('a pinned state written again at the same instant stays pinned and is not pruned', async () => {
    const first = await record(stateN(0, 0));
    assert.equal(await pinRun('SHIP-1', first.receipt), true);
    await record(stateN(1, 0));
    // The first state again, at the same instant: the same record, on the same key.
    const again = await record(stateN(0, 0));
    assert.equal(again.receipt, first.receipt);
    assert.equal(runFor(first.receipt).pinned, true);
    assert.equal(runs().length, 2);
    for (let n = 1; n <= 60; n += 1) await record(stateN(n % 5 === 0 ? 5 : n % 5, n));
    assert.equal(runFor(first.receipt).pinned, true);
    assert.equal(runs().length, 51);
    assert.equal(receipts().length, 51);
  });

  test('a pinned record is never pruned', async () => {
    const first = await record(stateN(0, 0));
    assert.equal(await pinRun('SHIP-1', first.receipt), true);
    assert.equal(runFor(first.receipt).pinned, true);
    for (let n = 1; n <= 70; n += 1) await record(stateN(n % 5 === 0 ? 5 : n % 5, n));
    assert.ok(runFor(first.receipt), 'the pinned record is still stored');
    assert.equal(fingerprint(runFor(first.receipt)), first.receipt);
    assert.equal(runs().length, 51); // the newest 50 and the pinned one
    assert.equal(receipts().length, 51);
  });

  test('a backlog over the cap is cleared in batches of 25 keys', async () => {
    faults.prune = true;
    for (let n = 0; n < 80; n += 1) await record(stateN(n % 7, n));
    assert.equal(runs().length, 80);
    faults.prune = false;
    await record(stateN(9, 80));
    assert.equal(runs().length, 50);
    assert.equal(receipts().length, 50);
  });

  test('the record just written is never pruned, even when its time is older than the rest', async () => {
    for (let n = 0; n < MAX_RUNS_PER_TARGET; n += 1) await record(stateN(n % 7, n + 100));
    const late = await record(stateN(9, 0)); // a clock that went backwards
    assert.match(late.receipt, FINGERPRINT);
    assert.ok(runFor(late.receipt), 'the receipt that was returned is stored');
  });
});

describe('pinning', () => {
  test('only a stored record for that exact target can be pinned', async () => {
    const r = await record();
    assert.equal(await pinRun('SHIP-2', r.receipt), false);
    assert.equal(await pinRun('SHIP-1', 'f'.repeat(64)), false);
    assert.equal(await pinRun('SHIP-1', 'not-a-receipt'), false);
    assert.equal(await pinRun('SHIP-1', null), false);
    assert.equal(runFor(r.receipt).pinned, false);
    assert.equal(await pinRun('SHIP-1', r.receipt), true);
    assert.equal(await pinRun('SHIP-1', r.receipt), true);
    assert.equal(runFor(r.receipt).pinned, true);
  });

  test('a pin is kept when the very same run is written again', async () => {
    const first = await record(stateN(0, 0));
    await pinRun('SHIP-1', first.receipt);
    await record(stateN(1, 0));
    const same = await record(stateN(0, 0)); // same inputs at the same instant: the same fingerprint and key
    assert.equal(same.receipt, first.receipt);
    assert.equal(runFor(first.receipt).pinned, true);
    assert.equal(runs().length, 2);
  });

  test('a storage failure is a no, not an error', async () => {
    const r = await record();
    faults.get = true;
    assert.equal(await pinRun('SHIP-1', r.receipt), false);
  });

  test('an index key that points at a different record pins nothing', async () => {
    const a = await record();
    const b = await record(stateN(1, 1));
    store.set(`${RECEIPT_PREFIX}${a.receipt}`, { ...store.get(`${RECEIPT_PREFIX}${a.receipt}`), runKey: store.get(`${RECEIPT_PREFIX}${b.receipt}`).runKey });
    assert.equal(await pinRun('SHIP-1', a.receipt), false);
    assert.equal(runFor(b.receipt).pinned, false);
  });
});

describe('a history failure never fakes a receipt', () => {
  test('read failure: no receipt, the warning, nothing written', async () => {
    faults.read = true;
    const r = await record();
    assert.deepEqual(r, { receipt: null, stateSince: null, policyHash: policyHash({}), warning: NOT_RECORDED });
    assert.equal(NOT_RECORDED, 'This run was not recorded.');
    assert.equal(store.size, 0);
    assert.equal(ops.transactions, 0);
  });

  test('write failure: no receipt, the warning, and neither the record nor the index key is stored', async () => {
    faults.write = true;
    const r = await record();
    assert.deepEqual(r, { receipt: null, stateSince: null, policyHash: policyHash({}), warning: NOT_RECORDED });
    assert.equal(store.size, 0);
  });

  test('write failure on a changed state does not hand back the previous state\'s receipt', async () => {
    const clean = await record();
    faults.write = true;
    const blocked = await record(stateN(1, 1));
    assert.equal(blocked.receipt, null);
    assert.equal(blocked.warning, NOT_RECORDED);
    assert.equal(runs().length, 1);
    assert.equal(runs()[0][1].fingerprint, clean.receipt);
  });

  test('prune failure: the run is stored, so its receipt stands', async () => {
    for (let n = 0; n < MAX_RUNS_PER_TARGET; n += 1) await record(stateN(n % 7, n));
    faults.prune = true;
    const r = await record(stateN(9, 60));
    assert.match(r.receipt, FINGERPRINT);
    assert.equal(r.warning, null);
    assert.ok(runFor(r.receipt));
  });

  test('a caller that does not say who it is, or says something unknown, is not recorded', async () => {
    for (const via of [undefined, null, '', 'cli', 'PANEL', 7]) {
      const input = engineInput();
      const r = await recordRun({ result: evaluateGate(input), scope: SCOPE, input, via });
      assert.equal(r.receipt, null, String(via));
      assert.equal(r.warning, NOT_RECORDED);
    }
    assert.equal(store.size, 0);
    assert.deepEqual([...VIA], ['panel', 'mcp', 'rovo', 'validator', 'board']);
  });

  test('a damaged newest record is replaced, not quoted', async () => {
    const first = await record();
    const [[key, value]] = runs();
    store.set(key, { ...value, score: 1 }); // no longer matches its own fingerprint
    const again = await record({ now: at(3) });
    assert.notEqual(again.receipt, first.receipt);
    assert.equal(fingerprint(runFor(again.receipt)), again.receipt);
    assert.equal(again.stateSince, at(3));
  });

  test('a result the receipt cannot describe is not recorded and does not throw', async () => {
    const input = engineInput();
    const result = { ...evaluateGate(input), score: NaN };
    const r = await recordRun({ result, scope: SCOPE, input, via: 'panel' });
    assert.equal(r.receipt, null);
    assert.equal(r.warning, NOT_RECORDED);
    assert.equal(store.size, 0);
    assert.equal((await recordRun({ result: null, scope: SCOPE, input, via: 'panel' })).receipt, null);
    assert.equal(safePolicyHash({ maxStaleDocDays: 31 }), policyHash({ maxStaleDocDays: 31 }));
  });

  test('more records under the key prefix than the read cap: not recorded, rather than acting on a partial list', async () => {
    for (let n = 0; n < 501; n += 1) store.set(`${runPrefix('SHIP-1')}${String(n).padStart(13, '0')}:x`, { target: 'ship-1', at: at(n), fingerprint: 'x' });
    const r = await record();
    assert.equal(r.receipt, null);
    assert.equal(r.warning, NOT_RECORDED);
    await assert.rejects(() => loadHistory('SHIP-1'));
  });
});

describe('targets that differ only in case or punctuation', () => {
  // The old key spelled the target out, upper-cased and with '+' and '/' as '-', so these
  // three shared one prefix and one read cap. The key is now a hash of the exact target.
  const A = 'release:SHIP:v1+a';
  const B = 'release:SHIP:v1-a';
  const C = 'release:SHIP:V1/A';

  test('each has its own key prefix', async () => {
    const prefixes = [A, B, C, 'SHIP-1', 'SHIP-10', 'ship-1', 'project:SHIP', 'release:SHIP:'].map(runPrefix);
    assert.equal(new Set(prefixes).size, prefixes.length);
    for (const p of prefixes) assert.match(p, /^gate-run:v1:[0-9a-f]{32}:$/);
    assert.ok(!prefixes.some((p, n) => prefixes.some((q, m) => n !== m && p.startsWith(q))));
    assert.equal(runPrefix(A), runPrefix('release:SHIP:v1+a')); // the same target, the same prefix
  });

  test('each sees only its own records', async () => {
    const a = await record({ target: A, gatedIssueKey: null });
    const b = await record({ ...stateN(1, 1), target: B, gatedIssueKey: null });
    const c = await record({ ...stateN(2, 2), target: C, gatedIssueKey: null });
    assert.equal(new Set(runs().map(([k]) => k.slice(0, runPrefix(A).length))).size, 3);
    for (const [target, mine] of [[A, a], [B, b], [C, c]]) {
      const h = await loadHistory(target);
      assert.deepEqual(h.runs.map((r) => r.receipt), [mine.receipt], target);
      assert.equal(h.changes.first, true);
    }
  });

  test("one target cannot fill another's read cap", async () => {
    // 600 records under the variants would have been past the cap of the shared prefix.
    for (let n = 0; n < 600; n += 1) store.set(`${runPrefix(n % 2 ? B : C)}${String(n).padStart(13, '0')}:x`, { target: n % 2 ? B : C, at: at(n), fingerprint: 'x' });
    const a = await record({ target: A, gatedIssueKey: null });
    assert.match(a.receipt, FINGERPRINT);
    assert.equal((await loadHistory(A)).runs.length, 1);
  });

  test("one target's writes never prune the other's records", async () => {
    for (let n = 0; n < MAX_RUNS_PER_TARGET; n += 1) await record({ ...stateN(n % 7, n), target: A, gatedIssueKey: null });
    for (let n = 0; n < 5; n += 1) await record({ ...stateN(n, 100 + n), target: B, gatedIssueKey: null });
    assert.equal((await loadHistory(A)).runs.length, 50);
    assert.equal((await loadHistory(B)).runs.length, 5);
    assert.equal(runs().length, 55);
  });

  test('the exact target inside the record is still checked: a record under the wrong prefix is not read', async () => {
    const a = await record({ target: A, gatedIssueKey: null });
    const [[key, value]] = runs();
    // The same record, filed under B's prefix by hand.
    store.set(`${runPrefix(B)}${key.slice(runPrefix(A).length)}`, value);
    assert.deepEqual((await loadHistory(B)).runs, []);
    const b = await record({ target: B, gatedIssueKey: null });
    assert.notEqual(b.receipt, a.receipt);
    assert.deepEqual((await loadHistory(B)).runs.map((r) => r.receipt), [b.receipt]);
  });

  test("one target's receipt cannot pin or be pinned through the other", async () => {
    const a = await record({ target: A, gatedIssueKey: null });
    assert.equal(await pinRun(B, a.receipt), false);
    assert.equal(runFor(a.receipt).pinned, false);
  });
});

describe('recording never holds a verdict up', () => {
  const turn = () => new Promise((resolve) => setImmediate(resolve));

  test('a store that is slow to answer: after 3 seconds the run comes back without a receipt', async () => {
    assert.equal(RECORD_BUDGET_MS, 3000);
    mock.timers.enable({ apis: ['setTimeout'] });
    let release;
    faults.hang = new Promise((resolve) => { release = resolve; });
    let settled = null;
    const pending = record().then((r) => (settled = r));
    await turn();
    mock.timers.tick(2999);
    await turn();
    assert.equal(settled, null, 'still inside the budget');
    mock.timers.tick(1);
    await turn();
    await turn();
    // Checked before anything waits on it: without the budget this would never come back.
    assert.notEqual(settled, null, 'the budget released the caller');
    const r = await pending;
    assert.deepEqual(r, { receipt: null, stateSince: null, policyHash: policyHash({}), warning: NOT_RECORDED });
    assert.equal(store.size, 0);

    // The store answers late. The write that was under way lands, and the next run with the
    // same state is handed that record's receipt: nothing was lost and nothing was invented.
    release();
    faults.hang = null;
    await turn();
    await turn();
    assert.equal(runs().length, 1);
    const next = await record({ now: at(1) });
    assert.equal(next.receipt, runs()[0][1].fingerprint);
    assert.equal(next.warning, null);
  });

  test("through the gate: the verdict is the engine's, with the not-recorded warning", async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    faults.hang = new Promise(() => {});
    const input = engineInput(stateN(1, 0));
    let settled = null;
    const pending = evaluateAndRecord(input, { scope: SCOPE, via: 'panel' }).then((r) => (settled = r));
    await turn();
    mock.timers.tick(RECORD_BUDGET_MS);
    await turn();
    await turn();
    assert.notEqual(settled, null, 'the verdict came back without waiting for storage');
    const r = await pending;
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.score, evaluateGate(input).score);
    assert.equal(r.receipt, null);
    assert.deepEqual(r.warnings, [{ rule: 'HISTORY', message: 'This run was not recorded.' }]);
  });

  test('a fast store is not affected, and no timer is left behind', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const r = await record();
    assert.match(r.receipt, FINGERPRINT);
    mock.timers.tick(10 * RECORD_BUDGET_MS); // nothing fires
    assert.equal(runs().length, 1);
  });
});

describe('deletes the store refuses', () => {
  const fillPastCap = async () => {
    const all = [];
    for (let n = 0; n <= MAX_RUNS_PER_TARGET; n += 1) all.push(await record(stateN(n % 7, n)));
    return all;
  };

  test('an index key that could not be deleted keeps its record, and the next prune finishes the job', async () => {
    faults.refuse = (key) => key.startsWith(RECEIPT_PREFIX);
    const all = await fillPastCap(); // the 51st write tries to prune the first
    assert.match(all[50].receipt, FINGERPRINT);
    assert.ok(runFor(all[0].receipt), 'the record is kept while its index key is');
    assert.equal(runs().length, 51);
    assert.equal(receipts().length, 51);

    faults.refuse = null;
    await record(stateN(9, 60));
    assert.equal(runs().length, 50);
    assert.equal(receipts().length, 50);
    assert.equal(store.has(`${RECEIPT_PREFIX}${all[0].receipt}`), false);
  });

  test('a record that could not be deleted is retried too, and no index key is left pointing at nothing', async () => {
    faults.refuse = (key) => key.startsWith(RUN_PREFIX);
    const all = await fillPastCap();
    assert.equal(runs().length, 51);
    assert.equal(receipts().length, 50); // the oldest record's index key went first
    faults.refuse = null;
    await record(stateN(9, 60));
    assert.equal(runs().length, 50);
    assert.equal(receipts().length, 50);
    for (const [key] of receipts()) assert.ok(store.has(store.get(key).runKey), 'every index key has its record');
    assert.equal(runFor(all[0].receipt), undefined);
  });

  test('every index key always has its record, whatever the store refuses', async () => {
    let n = 0;
    faults.refuse = () => (n += 1) % 3 === 0;
    for (let i = 0; i < 120; i += 1) await record(stateN(i % 7, i));
    for (const [key] of receipts()) assert.ok(store.has(store.get(key).runKey), key);
    faults.refuse = null;
    await record(stateN(9, 200));
    assert.equal(runs().length, 50);
    assert.equal(receipts().length, 50);
  });

  test('an index key is deleted only for a record whose key and fingerprint agree', async () => {
    const first = await record(stateN(0, 0));
    const second = await record(stateN(1, 1));
    await pinRun('SHIP-1', second.receipt); // the second record is kept for good
    // The oldest record is damaged so that it carries the second record's fingerprint.
    const firstKey = store.get(`${RECEIPT_PREFIX}${first.receipt}`).runKey;
    store.set(firstKey, { ...store.get(firstKey), fingerprint: second.receipt });
    for (let n = 2; n <= 60; n += 1) await record(stateN((n % 5) + 2, n));
    assert.equal(store.has(firstKey), false, 'the damaged record was pruned');
    // It did not take the pinned record's index key with it.
    assert.ok(store.has(`${RECEIPT_PREFIX}${second.receipt}`));
    assert.equal(runFor(second.receipt).fingerprint, second.receipt);
  });

  test('an index key whose record is gone is removed when it is met', async () => {
    const r = await record();
    store.delete(store.get(`${RECEIPT_PREFIX}${r.receipt}`).runKey);
    assert.equal(await pinRun('SHIP-1', r.receipt), false);
    assert.equal(store.has(`${RECEIPT_PREFIX}${r.receipt}`), false);
    assert.equal(store.size, 0);
  });
});

describe('two evaluations at the same moment', () => {
  test('both may write: both records are stored, both receipts are good, and history shows one state', async () => {
    const [a, b] = await Promise.all([record(stateN(1, 0)), record(stateN(1, 1), 'mcp')]);
    assert.match(a.receipt, FINGERPRINT);
    assert.match(b.receipt, FINGERPRINT);
    assert.notEqual(a.receipt, b.receipt);
    // This is the accepted outcome: two records for one state, each with its index key.
    assert.equal(runs().length, 2);
    assert.equal(receipts().length, 2);
    for (const receipt of [a.receipt, b.receipt]) {
      assert.equal(fingerprint(runFor(receipt)), receipt);
      assert.equal(reproduce(runFor(receipt)), true);
      assert.equal(await pinRun('SHIP-1', receipt), true);
    }
    assert.equal(runFor(a.receipt).stateHash, runFor(b.receipt).stateHash);

    // One state change, so one entry: the newer record, which is the one later runs quote.
    const h = await loadHistory('SHIP-1');
    assert.deepEqual(h.runs.map((r) => r.receipt), [b.receipt]);
    assert.equal(h.changes.first, true);
    const next = await record(stateN(1, 5));
    assert.equal(next.receipt, b.receipt);
    assert.equal(runs().length, 2);
  });

  test('the entry before a doubled state is compared with the state itself, not with its twin', async () => {
    await record(stateN(0, 0));
    await Promise.all([record(stateN(2, 10)), record(stateN(2, 11))]);
    const h = await loadHistory('SHIP-1');
    assert.deepEqual(h.runs.map((r) => r.verdict), ['BLOCK', 'PASS']);
    assert.deepEqual(h.changes.verdict, { from: 'PASS', to: 'BLOCK' });
    assert.deepEqual(h.changes.rules[0].added, ['SHIP-100', 'SHIP-101']);
    assert.equal(runs().length, 3);
  });

  test('the same state coming back later is a new entry: only records that follow one another are joined', async () => {
    await record(stateN(1, 0));
    await record(stateN(0, 1));
    await record(stateN(1, 2));
    assert.deepEqual((await loadHistory('SHIP-1')).runs.map((r) => r.verdict), ['BLOCK', 'PASS', 'BLOCK']);
  });
});

describe('loadHistory', () => {
  test('newest first, with what changed between the two newest, and nothing that was not stored for show', async () => {
    const clean = await record({}, 'mcp');
    const blocked = await record(stateN(2, 30));
    const h = await loadHistory('SHIP-1');
    assert.equal(h.kept, 50);
    assert.deepEqual(h.runs.map((r) => r.receipt), [blocked.receipt, clean.receipt]);
    assert.deepEqual(Object.keys(h.runs[0]).sort(), ['at', 'overridden', 'policyHash', 'rawVerdict', 'receipt', 'rules', 'score', 'verdict', 'verdictLabel', 'via']);
    assert.deepEqual([h.runs[0].via, h.runs[1].via], ['panel', 'mcp']);
    assert.deepEqual(h.changes.verdict, { from: 'PASS', to: 'BLOCK' });
    assert.deepEqual(h.changes.rules[0].added, ['SHIP-100', 'SHIP-101']);
    assert.deepEqual(h.runs[0].rules[0], { rule: 'NO_OPEN_BLOCKERS', status: 'BLOCK', code: 'OPEN_BLOCKERS', ids: ['SHIP-100', 'SHIP-101'] });
  });

  test('an empty history is empty, not an error; a failed read throws for the caller to report', async () => {
    assert.deepEqual(await loadHistory('SHIP-1'), { runs: [], changes: null, kept: 50 });
    faults.read = true;
    await assert.rejects(() => loadHistory('SHIP-1'));
  });

  test('at most the newest 50 are shown, even when pinned records make the store hold more', async () => {
    const first = await record(stateN(0, 0));
    await pinRun('SHIP-1', first.receipt);
    for (let n = 1; n <= 60; n += 1) await record(stateN((n % 5) + 1, n));
    const h = await loadHistory('SHIP-1');
    assert.equal(h.runs.length, 50);
    assert.ok(!h.runs.some((r) => r.receipt === first.receipt));
  });
});

// The property the whole feature rests on: whatever history does, the engine's answer is the
// answer. Each fixture situation is run plain, then through the gate's own recording step
// with history working, switched off and failing in each way.
describe('a verdict is identical with history on, off or failing', () => {
  const engineOnly = ({ scope, receipt, stateSince, policyHash: hash, ...rest }) => ({ ...rest, warnings: rest.warnings.filter((w) => w.rule !== 'HISTORY') });
  const historyWarnings = (r) => r.warnings.filter((w) => w.rule === 'HISTORY');
  const MODES = {
    on: { opts: { via: 'panel' }, receipt: true },
    'on, same state again': { opts: { via: 'mcp' }, receipt: true, keepStore: true },
    off: { opts: { via: 'validator', record: false }, receipt: false, silent: true },
    'off, with a note saying why': { opts: { via: 'mcp', record: false, unrecordedNote: 'No receipt for this run.' }, receipt: false, note: 'No receipt for this run.' },
    'read failing': { opts: { via: 'panel' }, fault: 'read', receipt: false },
    'write failing': { opts: { via: 'panel' }, fault: 'write', receipt: false },
    'prune failing': { opts: { via: 'panel' }, fault: 'prune', receipt: true },
    'caller not named': { opts: {}, receipt: false },
  };

  for (const { name, input } of V1_SITUATIONS) {
    test(name, async () => {
      const plain = JSON.stringify(evaluateGate(input));
      const scope = scopeFor(input.target);
      for (const [mode, { opts, fault, receipt, silent, note, keepStore }] of Object.entries(MODES)) {
        if (!keepStore) store.clear();
        Object.assign(faults, { read: false, write: false, prune: false, get: false, refuse: null, hang: null });
        if (fault) faults[fault] = true;
        const r = await evaluateAndRecord(structuredClone(input), { scope, ...opts });

        assert.equal(JSON.stringify(engineOnly(r)), plain, `${mode}: the engine result is untouched`);
        assert.deepEqual(r.scope, scope);
        assert.equal(r.policyHash, policyHash(input.policy), mode);
        if (receipt) {
          assert.match(r.receipt, FINGERPRINT, mode);
          assert.equal(runFor(r.receipt)?.fingerprint, r.receipt, `${mode}: the receipt's record is stored`);
          assert.equal(typeof r.stateSince, 'string');
          assert.deepEqual(historyWarnings(r), [], mode);
        } else {
          assert.equal(r.receipt, null, mode);
          assert.equal(r.stateSince, null, mode);
          assert.deepEqual(historyWarnings(r), silent ? [] : [{ rule: 'HISTORY', message: note ?? 'This run was not recorded.' }], mode);
          assert.equal(runs().length, 0, `${mode}: nothing was stored`);
        }
      }
    });
  }

  test('switched off means no read and no write at all', async () => {
    await evaluateAndRecord(engineInput(), { scope: SCOPE, via: 'validator', record: false });
    assert.deepEqual(ops, { queries: 0, transactions: 0, batchDeletes: 0 });
    assert.equal(store.size, 0);
  });

  test('scope notes are kept, and come before the history warning', async () => {
    faults.read = true;
    const r = await evaluateAndRecord(engineInput(), { scope: SCOPE, via: 'panel', notes: [{ rule: 'SCOPE', message: 'note' }] });
    assert.deepEqual(r.warnings.map((w) => w.rule), ['SCOPE', 'HISTORY']);
    assert.equal(r.verdict, 'PASS');
  });
});

// Receipts are pure: canonical JSON, the hashes, the projections, the diff and the re-run.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { evaluateGate, ENGINE_VERSION } from '../src/policy/engine.js';
import { DEFAULT_POLICY } from '../src/policy/defaults.js';
import {
  canonicalJson,
  describeRun,
  diffRuns,
  fingerprint,
  inputsHash,
  policyHash,
  projectInputs,
  projectRules,
  reproduce,
  stateHash,
  FINGERPRINT,
  RECEIPT_VERSION,
} from '../src/policy/receipt.js';
import { V1_SITUATIONS } from './fixtures/v1-situations.js';

const NOW = '2026-12-10T12:00:00.000Z';
const at = (hours) => new Date(Date.parse(NOW) + hours * 3600000).toISOString();
const SCOPE = { projectKey: 'SHIP', issueKey: 'SHIP-1', releaseTag: 'v2.4.0', serviceName: 'payments' };
const BLOCKER = { key: 'SHIP-7', summary: 'MARKER-SUMMARY sql injection', priority: 'Highest', labels: ['security-critical'], fixVersions: ['v2.4.0'], statusCategory: 'new', url: 'https://x/browse/SHIP-7' };
const INCIDENT = { key: 'OPS-3', summary: 'MARKER-SUMMARY outage', priority: 'Highest', labels: ['service:payments'], services: ['service:payments'], statusCategory: 'new' };
const DOC = { id: '9001', title: 'MARKER-TITLE rollback runbook', lastUpdated: at(-48), url: 'https://x/wiki/9001' };
const OVERRIDE = {
  id: 'o-1',
  target: 'SHIP-1',
  approver: 'MARKER-APPROVER',
  reason: 'MARKER-REASON approved by the CAB',
  recordedBy: 'MARKER-ACCOUNT',
  createdAt: at(-1),
  expiresAt: at(4),
  covers: [{ rule: 'NO_OPEN_BLOCKERS', code: 'OPEN_BLOCKERS', ids: ['SHIP-7'] }],
};
const input = (over = {}) => ({
  target: 'SHIP-1',
  serviceName: 'payments',
  releaseTag: 'v2.4.0',
  gatedIssueKey: 'SHIP-1',
  now: NOW,
  issues: [],
  incidents: [],
  docs: [DOC],
  overrides: [],
  sources: { jira: { ok: true }, incidents: { ok: true }, confluence: { ok: true } },
  ...over,
});
const run = (over = {}, scope = SCOPE) => {
  const i = input(over);
  return describeRun(evaluateGate(i), { scope, input: i });
};
const MARKERS = /MARKER-/;
const copyOf = (r) => JSON.parse(JSON.stringify(r));
// A forger who edits a record and then brings its own hashes back in line.
const rehash = (r) => {
  r.inputsHash = inputsHash(r.inputs);
  r.stateHash = stateHash(r);
  r.fingerprint = fingerprint(r);
  return r;
};

describe('canonical JSON', () => {
  test('does not depend on key order, at any depth', () => {
    const a = { b: 1, a: { d: [1, { y: 2, x: 1 }], c: null } };
    const b = { a: { c: null, d: [1, { x: 1, y: 2 }] }, b: 1 };
    assert.equal(canonicalJson(a), canonicalJson(b));
    assert.equal(canonicalJson(a), '{"a":{"c":null,"d":[1,{"x":1,"y":2}]},"b":1}');
  });
  test('array order is kept: it is part of the value', () => {
    assert.notEqual(canonicalJson([1, 2]), canonicalJson([2, 1]));
  });
  test('an undefined key is left out, so it equals a missing key', () => {
    assert.equal(canonicalJson({ a: 1, b: undefined }), canonicalJson({ a: 1 }));
    assert.equal(canonicalJson([undefined]), '[null]');
  });
  test('dates are written as UTC instants, strings are escaped', () => {
    assert.equal(canonicalJson({ t: new Date(NOW), s: 'a"b' }), `{"s":"a\\"b","t":"${NOW}"}`);
  });
  test('a value JSON cannot carry exactly throws instead of being rewritten', () => {
    for (const bad of [NaN, Infinity, -Infinity, () => 1, Symbol('x'), 10n]) assert.throws(() => canonicalJson({ v: bad }), TypeError);
  });
});

describe('fingerprint', () => {
  test('the same inputs give the same fingerprint, run after run', () => {
    const a = run({ issues: [BLOCKER] });
    const b = run({ issues: [{ ...BLOCKER }] });
    assert.match(a.fingerprint, FINGERPRINT);
    assert.equal(a.fingerprint, b.fingerprint);
    assert.equal(a.stateHash, b.stateHash);
    assert.equal(a.v, RECEIPT_VERSION);
    assert.equal(a.engine, ENGINE_VERSION);
    assert.equal(fingerprint(a), a.fingerprint);
    assert.equal(stateHash(a), a.stateHash);
  });

  test('issue order in the input does not change it', () => {
    const second = { ...BLOCKER, key: 'SHIP-8' };
    assert.equal(run({ issues: [BLOCKER, second] }).fingerprint, run({ issues: [second, BLOCKER] }).fingerprint);
  });

  test('any single field change changes it', () => {
    const base = run({ issues: [BLOCKER] });
    const changed = {
      v: 2,
      engine: base.engine + 1,
      target: 'SHIP-2',
      scope: { ...base.scope, releaseTag: 'v2.4.1' },
      at: at(1),
      verdict: 'PASS',
      rawVerdict: 'WARN',
      score: base.score - 1,
      rules: base.rules.map((r, i) => (i === 0 ? { ...r, ids: [...r.ids, 'SHIP-9'] } : r)),
      overrideId: 'o-9',
      policyHash: 'f'.repeat(64),
      inputsHash: 'e'.repeat(64),
    };
    const seen = new Set([base.fingerprint]);
    for (const [field, value] of Object.entries(changed)) {
      const fp = fingerprint({ ...base, [field]: value });
      assert.ok(!seen.has(fp), `${field} is covered by the fingerprint`);
      seen.add(fp);
    }
    // Each part of a rule is covered too.
    for (const part of ['rule', 'status', 'code']) {
      const rules = base.rules.map((r, i) => (i === 0 ? { ...r, [part]: 'X' } : r));
      assert.notEqual(fingerprint({ ...base, rules }), base.fingerprint, part);
    }
    // Fields that are not part of the receipt do not move it.
    assert.equal(fingerprint({ ...base, via: 'mcp', pinned: true, verdictLabel: 'other', inputs: null }), base.fingerprint);
  });

  test('a changed input changes the receipt even when the verdict stays the same', () => {
    const quiet = { key: 'SHIP-20', summary: 'x', priority: 'Low', labels: [], fixVersions: [], statusCategory: 'new' };
    const a = run({ issues: [quiet] });
    const b = run({ issues: [{ ...quiet, labels: ['docs'] }] });
    assert.equal(a.stateHash, b.stateHash);
    assert.notEqual(a.inputsHash, b.inputsHash);
    assert.notEqual(a.fingerprint, b.fingerprint);
  });

  test('the override is part of the state: replacing one override with another is a state change', () => {
    const first = run({ issues: [BLOCKER], overrides: [OVERRIDE] });
    const second = run({ issues: [BLOCKER], overrides: [{ ...OVERRIDE, id: 'o-2' }] });
    // Everything a person sees is the same: verdict, score, rules and policy.
    assert.deepEqual([second.verdict, second.rawVerdict, second.score, second.rules, second.policyHash], [first.verdict, first.rawVerdict, first.score, first.rules, first.policyHash]);
    assert.deepEqual([first.overrideId, second.overrideId], ['o-1', 'o-2']);
    assert.notEqual(second.stateHash, first.stateHash);
    assert.notEqual(stateHash({ ...first, overrideId: null }), first.stateHash);
    assert.equal(stateHash({ ...first }), first.stateHash);
  });

  test('evidence ids are sorted, whatever order the engine lists them in', () => {
    // The engine lists P1 incidents before P2 ones, so its own order here is OPS-9, OPS-1.
    const p1 = { key: 'OPS-9', severity: 'P1', services: ['payments'], statusCategory: 'new' };
    const p2 = { key: 'OPS-1', severity: 'P2', services: ['payments'], statusCategory: 'new' };
    const i = input({ incidents: [p2, p1] });
    const result = evaluateGate(i);
    assert.deepEqual(result.rules[1].evidence.map((e) => e.id), ['OPS-9', 'OPS-1']);
    assert.deepEqual(projectRules(result.rules, projectInputs(i))[1].ids, ['OPS-1', 'OPS-9']);
  });

  test('the state hash ignores the time and the inputs, and follows everything shown', () => {
    const a = run({ issues: [BLOCKER] });
    const later = run({ issues: [BLOCKER], now: at(2) });
    assert.equal(a.stateHash, later.stateHash);
    assert.notEqual(a.fingerprint, later.fingerprint);
    assert.notEqual(a.stateHash, run({ issues: [BLOCKER, { ...BLOCKER, key: 'SHIP-8' }] }).stateHash);
    assert.notEqual(a.stateHash, run({ issues: [BLOCKER], policy: { maxStaleDocDays: 31 } }).stateHash);
    assert.notEqual(a.stateHash, run({ issues: [BLOCKER], overrides: [OVERRIDE] }).stateHash);
    assert.notEqual(a.stateHash, run({ issues: [BLOCKER] }, { ...SCOPE, serviceName: 'search' }).stateHash);
  });
});

describe('policy hash', () => {
  test('is the hash of the effective policy: stored and normalised forms agree', () => {
    assert.equal(policyHash({}), policyHash(DEFAULT_POLICY));
    assert.equal(policyHash(undefined), policyHash(DEFAULT_POLICY));
    assert.equal(policyHash({ maxStaleDocDays: 30, unknownKey: 1 }), policyHash(DEFAULT_POLICY));
    assert.notEqual(policyHash({ maxStaleDocDays: 31 }), policyHash(DEFAULT_POLICY));
    assert.equal(run().policyHash, policyHash(DEFAULT_POLICY));
  });
});

describe('what a run record is built from', () => {
  const BOTH = { ...OVERRIDE, covers: [...OVERRIDE.covers, { rule: 'NO_ACTIVE_INCIDENTS', code: 'ACTIVE_P1', ids: ['OPS-3'] }] };
  const everything = { issues: [BLOCKER], incidents: [INCIDENT], overrides: [BOTH] };

  test('no summary, page title, account id, approver or reason is in it', () => {
    const r = run(everything);
    assert.equal(r.verdictLabel, 'PASS (OVERRIDDEN)');
    assert.doesNotMatch(JSON.stringify(r), MARKERS);
    assert.doesNotMatch(JSON.stringify(r), /https?:/);
  });

  test('inputs keep exactly the named fields', () => {
    const p = projectInputs(input(everything));
    assert.deepEqual(p.issues, [{ key: 'SHIP-7', priority: 'Highest', labels: ['security-critical'], statusCategory: 'new', fixVersions: ['v2.4.0'] }]);
    assert.deepEqual(p.incidents, [{ key: 'OPS-3', severity: null, priority: 'Highest', labels: ['service:payments'], services: ['service:payments'], statusCategory: 'new' }]);
    assert.deepEqual(p.docs, [{ id: '9001', lastUpdated: at(-48) }]);
    assert.deepEqual(p.sources, { jira: { ok: true }, incidents: { ok: true, notApplicable: false }, confluence: { ok: true }, release: { ok: true } });
    assert.deepEqual(p.overrides, [{ id: 'o-1', target: 'SHIP-1', createdAt: at(-1), expiresAt: at(4), attested: true, covers: BOTH.covers }]);
    assert.equal(p.now, NOW);
    assert.deepEqual(Object.keys(p).sort(), ['docs', 'gatedIssueKey', 'incidents', 'issues', 'now', 'overrides', 'policyBlocking', 'releaseTag', 'serviceName', 'sources', 'target']);
    assert.equal(inputsHash(p), inputsHash(projectInputs(input(everything))));
  });

  test('rules keep the rule, status, code and sorted ids, and no message or label', () => {
    const i = input({ issues: [{ ...BLOCKER, key: 'SHIP-9' }, BLOCKER] });
    const rules = projectRules(evaluateGate(i).rules, projectInputs(i));
    assert.deepEqual(rules[0], { rule: 'NO_OPEN_BLOCKERS', status: 'BLOCK', code: 'OPEN_BLOCKERS', ids: ['SHIP-7', 'SHIP-9'] });
    assert.deepEqual(rules.map((r) => Object.keys(r).join()), Array(rules.length).fill('rule,status,code,ids'));
  });

  test('a page with no id never puts its title in the record', () => {
    const r = run({ docs: [{ title: 'MARKER-TITLE no id', lastUpdated: at(-24) }] });
    assert.deepEqual(r.rules.find((x) => x.rule === 'RUNBOOK_FRESHNESS').ids, ['unidentified-page']);
    assert.doesNotMatch(JSON.stringify(r), MARKERS);
  });

  test('an unreadable source is kept as a flag, without the error text', () => {
    const r = run({ sources: { jira: { ok: false, error: 'MARKER-ERROR token=abc' }, incidents: { ok: true, notApplicable: true }, confluence: { ok: true } } });
    assert.deepEqual(r.inputs.sources, { jira: { ok: false }, incidents: { ok: true, notApplicable: true }, confluence: { ok: true }, release: { ok: true } });
    assert.doesNotMatch(JSON.stringify(r), MARKERS);
  });
});

describe('reproduce', () => {
  test('true for a stored run, for every situation the engine fixtures cover', () => {
    for (const { name, input: i } of V1_SITUATIONS) {
      // The fixtures are engine inputs with no issue being gated, so the scope has none either.
      const scope = { projectKey: 'SHIP', issueKey: null, releaseTag: null, serviceName: i.serviceName };
      const r = describeRun(evaluateGate(i), { scope, input: i });
      assert.equal(reproduce(JSON.parse(JSON.stringify(r))), true, name);
    }
  });

  test('true with an override, a freeze, a release limit and an invalid stored policy value', () => {
    const windows = [{ id: 'holiday', name: 'Holiday freeze', from: at(-1), to: at(24) }];
    const cases = {
      overridden: { issues: [BLOCKER], overrides: [OVERRIDE] },
      'override that does not cover': { issues: [BLOCKER, { ...BLOCKER, key: 'SHIP-8' }], overrides: [OVERRIDE] },
      'override with no approver is not valid': { issues: [BLOCKER], overrides: [{ ...OVERRIDE, approver: '' }] },
      freeze: { policy: { freezeWindows: windows } },
      'release limit': { issues: [{ ...BLOCKER, priority: 'Low', labels: [] }], policy: { maxUnfinishedIssues: 0 } },
      'invalid freeze windows': { policy: { freezeWindows: 'none' } },
      'invalid release limit': { policy: { maxUnfinishedIssues: 'many' } },
      'two runbooks of the same age': { docs: [{ ...DOC, id: '2', title: 'B runbook' }, { ...DOC, id: '1', title: 'A runbook' }] },
    };
    for (const [name, over] of Object.entries(cases)) {
      const r = run(over);
      assert.equal(reproduce(JSON.parse(JSON.stringify(r))), true, name);
    }
    assert.equal(run(cases.overridden).verdictLabel, 'PASS (OVERRIDDEN)');
    assert.equal(run(cases['invalid freeze windows']).rules.find((x) => x.rule === 'CHANGE_FREEZE').code, 'POLICY_INVALID');
    assert.deepEqual(run(cases['two runbooks of the same age']).rules.find((x) => x.rule === 'RUNBOOK_FRESHNESS').ids, ['1']);
  });

  test('true when the fix version name could not be read, and that flag is part of what is hashed', () => {
    const unreadable = { releaseTag: null, policy: { maxUnfinishedIssues: 0 }, sources: { release: { ok: false, error: 'the fix version name has no usable characters' } } };
    const NO_RELEASE = { ...SCOPE, releaseTag: null }; // the searches were not narrowed by a release
    const r = run(unreadable, NO_RELEASE);
    const rule = r.rules.find((x) => x.rule === 'RELEASE_SCOPE_COMPLETE');
    assert.deepEqual([rule.status, rule.code, r.verdict], ['BLOCK', 'SOURCE_UNAVAILABLE', 'BLOCK']);
    assert.deepEqual(r.inputs.sources.release, { ok: false });
    assert.equal(reproduce(JSON.parse(JSON.stringify(r))), true);
    // Without the flag the same gate reads "no release in scope" and passes: a different run.
    const readable = run({ ...unreadable, sources: {} }, NO_RELEASE);
    assert.equal(readable.verdict, 'PASS');
    assert.notEqual(readable.inputsHash, r.inputsHash);
    assert.notEqual(readable.stateHash, r.stateHash);
    // A record written before the flag existed has no `release` entry and still re-runs.
    const older = JSON.parse(JSON.stringify(readable));
    delete older.inputs.sources.release;
    assert.equal(reproduce(rehash(older)), true);
  });

  test('true for a fix version name the gate would not put in a query; the name is kept as the engine was given it', () => {
    for (const name of ['2.0 (hotfix)', 'He said "ship it"', "v1' OR project = OPS --", 'v3\u0000 (rc)\n\u202e', `${'r'.repeat(254)}AB${'c'.repeat(44)}`]) {
      const story = (key, versions) => ({ key, summary: 'MARKER-SUMMARY', priority: 'Low', labels: [], fixVersions: versions, statusCategory: 'new' });
      const r = run({ releaseTag: name, policy: { maxUnfinishedIssues: 0 }, issues: [story('SHIP-20', [name]), story('SHIP-21', ['v2.4.0']), story('SHIP-22', [name.toUpperCase()])] }, { ...SCOPE, releaseTag: null });
      const rule = r.rules.find((x) => x.rule === 'RELEASE_SCOPE_COMPLETE');
      assert.deepEqual([rule.status, rule.code, rule.ids], ['BLOCK', 'UNFINISHED_WORK', ['SHIP-20', 'SHIP-22']], JSON.stringify(name));
      assert.equal(r.inputs.releaseTag, name);
      assert.equal(r.scope.releaseTag, null); // the searches were not narrowed by it
      assert.equal(reproduce(JSON.parse(JSON.stringify(r))), true, JSON.stringify(name));
      // Counting against a different name is a different run.
      const other = JSON.parse(JSON.stringify(r));
      other.inputs.releaseTag = 'v2.4.0';
      assert.equal(reproduce(other), false);
    }
  });

  test('true when a policy layer could not be read: both rules block with POLICY_INVALID and the marker text is not stored', () => {
    for (const marker of ['unreadable SHIPFENCE_POLICY variable', 'unreadable stored policy']) {
      const r = run({ policy: { freezeWindows: marker, maxUnfinishedIssues: marker, maxStaleDocDays: 14 } });
      assert.equal(r.verdict, 'BLOCK');
      assert.deepEqual(r.rules.filter((x) => x.code === 'POLICY_INVALID').map((x) => x.rule), ['CHANGE_FREEZE', 'RELEASE_SCOPE_COMPLETE']);
      assert.deepEqual(r.inputs.policyBlocking, ['freezeWindows', 'maxUnfinishedIssues']);
      assert.match(r.fingerprint, FINGERPRINT);
      // The hash is of the policy in effect: defaults for the unreadable keys, the rest as set.
      assert.equal(r.policyHash, policyHash({ maxStaleDocDays: 14 }));
      assert.deepEqual(r.policy.freezeWindows, []);
      assert.ok(!JSON.stringify(r).includes('unreadable'));
      assert.equal(reproduce(JSON.parse(JSON.stringify(r))), true);
      // The same effective policy with nothing invalid is a different state: its rules pass.
      assert.notEqual(run({ policy: { maxStaleDocDays: 14 } }).stateHash, r.stateHash);
      // Dropping the "blocking" note from the stored inputs no longer reproduces the verdict.
      const repaired = JSON.parse(JSON.stringify(r));
      repaired.inputs.policyBlocking = [];
      assert.equal(reproduce(rehash(repaired)), false);
    }
  });

  test('false after any stored input is tampered with', () => {
    const r = JSON.parse(JSON.stringify(run({ issues: [BLOCKER], incidents: [INCIDENT] })));
    const tampered = [
      (x) => (x.inputs.issues[0].priority = 'Low'), // would turn the blocker rule to a pass
      (x) => (x.inputs.issues[0].labels = []),
      (x) => (x.inputs.issues = []),
      (x) => (x.inputs.incidents[0].statusCategory = 'done'),
      (x) => (x.inputs.docs[0].lastUpdated = at(-24 * 400)),
      (x) => (x.inputs.sources.jira.ok = false),
      (x) => (x.inputs.sources.release.ok = false),
      (x) => (x.inputs.releaseTag = 'v9'),
      (x) => (x.inputs.now = at(1)),
      (x) => x.inputs.issues.push({ key: 'SHIP-99', priority: 'Low', labels: [], statusCategory: 'new', fixVersions: [] }), // verdict unchanged, input changed
      (x) => (x.policy.maxOpenBlockers = 5),
      (x) => (x.verdict = 'PASS'),
      (x) => (x.score = 100),
      (x) => (x.rules[0].ids = []),
      (x) => (x.rules[0].status = 'PASS'),
    ];
    assert.equal(reproduce(r), true);
    tampered.forEach((change, n) => {
      const copy = JSON.parse(JSON.stringify(r));
      change(copy);
      assert.equal(reproduce(copy), false, `change ${n}`);
    });
  });

  test('false when the record does not match its own fingerprint: target, scope and time cannot be edited', () => {
    const r = copyOf(run({ issues: [BLOCKER] }));
    assert.equal(reproduce(r), true);
    // The reviewer's probe: the record is moved to another issue and another day.
    const moved = copyOf(r);
    moved.target = 'OTHER-9';
    moved.scope.issueKey = 'OTHER-9';
    moved.at = '2020-01-01T00:00:00.000Z';
    assert.equal(reproduce(moved), false);
    for (const [field, value] of Object.entries({ at: at(5), target: 'SHIP-2', fingerprint: 'f'.repeat(64), v: 2, engine: 1, rawVerdict: 'WARN' })) {
      assert.equal(reproduce({ ...copyOf(r), [field]: value }), false, field);
    }
    assert.equal(reproduce({ ...copyOf(r), scope: { ...r.scope, serviceName: 'search' } }), false);
    assert.equal(reproduce({ ...copyOf(r), fingerprint: undefined }), false);
    // Not part of the receipt, so not part of the check.
    assert.equal(reproduce({ ...copyOf(r), via: 'mcp', pinned: true, seq: 9 }), true);
  });

  test('false when the fingerprint is brought back in line but the inputs are for another target, time or scope', () => {
    const r = copyOf(run({ issues: [BLOCKER] }));
    const forged = (change) => {
      const copy = copyOf(r);
      change(copy);
      return rehash(copy); // inputsHash and fingerprint agree with the edited record again
    };
    const cases = {
      'record target': (x) => (x.target = 'OTHER-9'),
      'record time': (x) => (x.at = at(5)),
      'record issue': (x) => (x.scope.issueKey = 'SHIP-2'),
      'record service': (x) => (x.scope.serviceName = 'search'),
      'record release': (x) => (x.scope.releaseTag = 'v9'),
      'inputs target': (x) => (x.inputs.target = 'OTHER-9'),
      'inputs time': (x) => (x.inputs.now = at(5)),
      'inputs issue': (x) => (x.inputs.gatedIssueKey = 'SHIP-2'),
      'inputs service': (x) => (x.inputs.serviceName = 'search'),
      'inputs release': (x) => (x.inputs.releaseTag = 'v9'),
    };
    for (const [name, change] of Object.entries(cases)) assert.equal(reproduce(forged(change)), false, name);
    assert.equal(reproduce(forged(() => {})), true);
  });

  test('false when the policy was changed and the verdict would be the same', () => {
    const r = copyOf(run({ issues: [BLOCKER] }));
    const copy = copyOf(r);
    copy.policy.maxStaleDocDays += 1; // the runbook is two days old either way
    assert.equal(evaluateGate(input({ issues: [BLOCKER], policy: copy.policy })).verdict, r.verdict);
    assert.equal(reproduce(copy), false);
    // The policy hash on its own, moved to another policy, fails too: the re-run is hashed and compared.
    const swapped = copyOf(r);
    swapped.policyHash = policyHash({ maxStaleDocDays: 31 });
    assert.equal(reproduce(rehash(swapped)), false);
  });

  test('false when the override on the record is not the one the engine finds', () => {
    const overridden = copyOf(run({ issues: [BLOCKER], overrides: [OVERRIDE] }));
    assert.equal(overridden.overrideId, 'o-1');
    assert.equal(reproduce(overridden), true);
    const dropped = copyOf(overridden);
    dropped.overrideId = null;
    assert.equal(reproduce(copyOf(dropped)), false);
    assert.equal(reproduce(rehash(dropped)), false); // even with the hashes brought back in line
    const renamed = copyOf(overridden);
    renamed.overrideId = 'o-x';
    assert.equal(reproduce(rehash(renamed)), false);

    const plain = copyOf(run({ issues: [BLOCKER] }));
    assert.equal(plain.overrideId, null);
    const claimed = copyOf(plain);
    claimed.overrideId = 'o-x';
    assert.equal(reproduce(copyOf(claimed)), false);
    assert.equal(reproduce(rehash(claimed)), false);
  });

  test("says so when the inputs were not kept, and is false for something that is not a record", () => {
    assert.equal(reproduce({ ...run(), inputs: null }), 'inputs-not-stored');
    // A record that does not match its own fingerprint is false before the inputs are looked at.
    assert.equal(reproduce({ ...run(), inputs: null, score: 1 }), false);
    for (const bad of [null, undefined, 'x', 7]) assert.equal(reproduce(bad), false);
    assert.equal(reproduce({ inputs: {} }), false);
  });
});

describe('diffRuns', () => {
  const blocked = run({ issues: [BLOCKER] });

  test('no previous run: first, nothing compared', () => {
    assert.deepEqual(diffRuns(undefined, blocked), { first: true, changed: false, scope: null, verdict: null, rawVerdict: null, score: null, rules: [], policyChanged: false, override: null });
  });

  test('the same state: nothing changed', () => {
    const d = diffRuns(blocked, run({ issues: [BLOCKER], now: at(3) }));
    assert.equal(d.changed, false);
    assert.equal(d.first, false);
  });

  test('a verdict change with the rule and the evidence behind it', () => {
    const d = diffRuns(run(), blocked);
    assert.deepEqual(d.verdict, { from: 'PASS', to: 'BLOCK' });
    assert.deepEqual(d.rawVerdict, { from: 'PASS', to: 'BLOCK' });
    assert.deepEqual(d.score, { from: 100, to: 60 });
    assert.deepEqual(d.rules, [{ rule: 'NO_OPEN_BLOCKERS', status: { from: 'PASS', to: 'BLOCK' }, code: { from: 'OK', to: 'OPEN_BLOCKERS' }, added: ['SHIP-7'], removed: [] }]);
    assert.equal(d.changed, true);
    assert.equal(d.policyChanged, false);
  });

  test('evidence added and removed under a rule whose status did not change', () => {
    const d = diffRuns(blocked, run({ issues: [{ ...BLOCKER, key: 'SHIP-8' }] }));
    assert.equal(d.verdict, null);
    assert.deepEqual(d.rules, [{ rule: 'NO_OPEN_BLOCKERS', status: null, code: null, added: ['SHIP-8'], removed: ['SHIP-7'] }]);
    assert.equal(d.changed, true);
  });

  test('a code change alone is a change', () => {
    const p1 = { ...INCIDENT, severity: 'P1' };
    const d = diffRuns(run({ incidents: [p1], policy: { blockOnActiveP1: false } }), run({ incidents: [{ ...p1, severity: 'P2' }], policy: { blockOnActiveP1: false } }));
    assert.deepEqual(d.rules[0].code, { from: 'ACTIVE_P1', to: 'ACTIVE_P2' });
    assert.equal(d.rules[0].status, null);
  });

  test('an override starting, ending and being replaced', () => {
    const overridden = run({ issues: [BLOCKER], overrides: [OVERRIDE] });
    const started = diffRuns(blocked, overridden);
    assert.equal(started.override, 'started');
    assert.deepEqual(started.verdict, { from: 'BLOCK', to: 'PASS (OVERRIDDEN)' });
    assert.equal(started.rawVerdict, null);
    assert.equal(diffRuns(overridden, blocked).override, 'ended');
    assert.equal(diffRuns(overridden, run({ issues: [BLOCKER], overrides: [{ ...OVERRIDE, id: 'o-2' }] })).override, 'replaced');
    // Fixed while overridden: the verdict word changes even though both are a pass.
    assert.deepEqual(diffRuns(overridden, run()).verdict, { from: 'PASS (OVERRIDDEN)', to: 'PASS' });
  });

  test('a change of what was checked is reported as a scope change', () => {
    const before = run({ incidents: [INCIDENT] });
    const moved = run({ incidents: [INCIDENT], serviceName: 'search' }, { ...SCOPE, serviceName: 'search' });
    const d = diffRuns(before, moved);
    assert.deepEqual(d.scope, { releaseTag: null, serviceName: { from: 'payments', to: 'search' } });
    assert.equal(d.changed, true);
    // The incident is for payments, so it leaves the list: the scope line is what explains that.
    assert.deepEqual(d.rules.map((r) => [r.rule, r.removed]), [['NO_ACTIVE_INCIDENTS', ['OPS-3']]]);
    const rereleased = diffRuns(run(), run({ releaseTag: 'v2.5.0' }, { ...SCOPE, releaseTag: 'v2.5.0' }));
    assert.deepEqual(rereleased.scope, { releaseTag: { from: 'v2.4.0', to: 'v2.5.0' }, serviceName: null });
    assert.equal(rereleased.changed, true);
    assert.equal(diffRuns(run(), run({}, { ...SCOPE, serviceName: null })).scope.serviceName.to, null);
    assert.equal(diffRuns(run(), run({ now: at(1) })).scope, null);
  });

  test('a policy change is reported even when nothing else moved', () => {
    const d = diffRuns(run(), run({ policy: { maxStaleDocDays: 60 } }));
    assert.equal(d.policyChanged, true);
    assert.equal(d.changed, true);
    assert.deepEqual(d.rules, []);
  });

  test('a rule that exists on one side only is listed', () => {
    const older = { ...blocked, rules: blocked.rules.filter((r) => r.rule !== 'CHANGE_FREEZE') };
    const d = diffRuns(older, blocked);
    assert.deepEqual(d.rules, [{ rule: 'CHANGE_FREEZE', status: { from: null, to: 'PASS' }, code: { from: null, to: 'OK' }, added: [], removed: [] }]);
  });
});

describe('the receipt module is pure', () => {
  const source = readFileSync(new URL('../src/policy/receipt.js', import.meta.url), 'utf8');
  test('imports node:crypto and the policy modules only, and reads no clock', () => {
    const imports = [...source.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
    assert.deepEqual(imports.sort(), ['./defaults.js', './engine.js', 'node:crypto']);
    assert.ok(!/Date\.now\(|new Date\(\)|setTimeout|setInterval|process\.|fetch\(/.test(source));
  });
});

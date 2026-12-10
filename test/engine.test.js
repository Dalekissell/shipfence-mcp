import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  evaluateGate,
  evaluateBlockers,
  evaluateIncidents,
  evaluateRunbook,
  isOverrideValid,
  findActiveOverride,
  overrideCovers,
  coverageFor,
  CODE,
  buildOverride,
  pruneOverrides,
  normalizeSeverity,
  scoreFor,
  RULES,
} from '../src/policy/engine.js';
import { normalizePolicy, DEFAULT_POLICY } from '../src/policy/defaults.js';

const NOW = '2026-12-10T12:00:00.000Z';
const { policy: P } = normalizePolicy({});
const daysAgo = (n) => new Date(Date.parse(NOW) - n * 86400000).toISOString();
const hoursFromNow = (h) => new Date(Date.parse(NOW) + h * 3600000).toISOString();

const freshDoc = { id: '1', title: 'Payments rollback runbook', lastUpdated: daysAgo(3), url: 'https://x/wiki/1' };
const cleanInput = (over = {}) => ({
  target: 'SHIP-1',
  serviceName: 'payments',
  now: NOW,
  issues: [],
  incidents: [],
  docs: [freshDoc],
  overrides: [],
  ...over,
});

describe('policy defaults', () => {
  test('empty policy gives defaults', () => {
    const { policy, invalid } = normalizePolicy(undefined);
    assert.equal(policy.maxOpenBlockers, 0);
    assert.equal(policy.blockOnActiveP1, true);
    assert.equal(policy.requireRollbackRunbook, true);
    assert.equal(policy.maxStaleDocDays, 30);
    assert.deepEqual(invalid, []);
  });
  test('invalid values fall back to defaults and are reported, never loosening the gate', () => {
    const { policy, invalid } = normalizePolicy({ maxOpenBlockers: -1, blockOnActiveP1: 'no', maxStaleDocDays: 0, extra: 1 });
    assert.equal(policy.maxOpenBlockers, 0);
    assert.equal(policy.blockOnActiveP1, true);
    assert.equal(policy.maxStaleDocDays, 30);
    assert.deepEqual(invalid.sort(), ['blockOnActiveP1', 'maxOpenBlockers', 'maxStaleDocDays']);
    assert.equal('extra' in policy, false);
  });
  test('empty or non-string lists fall back to defaults and are reported', () => {
    const { policy, invalid } = normalizePolicy({ blockerPriorities: [], blockerLabels: [''], incidentIssueTypes: [1], incidentProjectKeys: ['bad key'] });
    assert.deepEqual(policy.blockerPriorities, ['Highest', 'Blocker']);
    assert.deepEqual(policy.blockerLabels, ['security-critical']);
    assert.deepEqual(policy.incidentIssueTypes, ['Incident', '[System] Incident']);
    assert.deepEqual(policy.incidentProjectKeys, []);
    assert.deepEqual(invalid.sort(), ['blockerLabels', 'blockerPriorities', 'incidentIssueTypes', 'incidentProjectKeys']);
  });
  test('an empty blocker list can never switch the blocker rule off', () => {
    const r = evaluateGate(cleanInput({ policy: { blockerPriorities: [], blockerLabels: [] }, issues: [{ key: 'A-1', priority: 'Highest', statusCategory: 'x' }] }));
    assert.equal(r.verdict, 'BLOCK');
  });
  test('a returned policy is a copy: changing it does not change the defaults', () => {
    normalizePolicy({}).policy.blockerLabels.push('x');
    assert.deepEqual(normalizePolicy({}).policy.blockerLabels, ['security-critical']);
  });
  test('numbers have ceilings: a threshold big enough to switch a rule off is rejected', () => {
    const { policy, invalid } = normalizePolicy({ maxOpenBlockers: 999999, maxStaleDocDays: 1e21, maxOverrideHours: 721 });
    assert.equal(policy.maxOpenBlockers, 0);
    assert.equal(policy.maxStaleDocDays, 30);
    assert.equal(policy.maxOverrideHours, 72);
    assert.deepEqual(invalid.sort(), ['maxOpenBlockers', 'maxOverrideHours', 'maxStaleDocDays']);
    const ok = normalizePolicy({ maxOpenBlockers: 100, maxStaleDocDays: 3650, maxOverrideHours: 720 });
    assert.deepEqual(ok.invalid, []);
  });
  test('lists have ceilings on length and item size', () => {
    const long = normalizePolicy({ blockerLabels: Array.from({ length: 51 }, (_, i) => `l${i}`), blockerPriorities: ['x'.repeat(101)] });
    assert.deepEqual(long.invalid.sort(), ['blockerLabels', 'blockerPriorities']);
  });
  test('defaults are frozen', () => {
    assert.throws(() => { DEFAULT_POLICY.maxOpenBlockers = 5; });
  });
});

describe('Rule 1 NO_OPEN_BLOCKERS', () => {
  test('passes with no issues', () => {
    assert.equal(evaluateBlockers([], P).status, 'PASS');
  });
  test('blocks on open Highest priority issue', () => {
    const r = evaluateBlockers([{ key: 'SHIP-2', priority: 'Highest', labels: [], statusCategory: 'In Progress', url: 'u' }], P);
    assert.equal(r.status, 'BLOCK');
    assert.equal(r.evidence[0].url, 'u');
  });
  test('blocks on open Blocker priority, case-insensitive', () => {
    assert.equal(evaluateBlockers([{ key: 'A-1', priority: 'blocker', statusCategory: 'To Do' }], P).status, 'BLOCK');
  });
  test('blocks on security-critical label regardless of priority', () => {
    const r = evaluateBlockers([{ key: 'A-1', priority: 'Low', labels: ['Security-Critical'], statusCategory: 'new' }], P);
    assert.equal(r.status, 'BLOCK');
  });
  test('ignores Done blockers', () => {
    assert.equal(evaluateBlockers([{ key: 'A-1', priority: 'Highest', statusCategory: 'Done' }], P).status, 'PASS');
  });
  test('ignores non-blocker open issues', () => {
    assert.equal(evaluateBlockers([{ key: 'A-1', priority: 'Medium', labels: ['ui'], statusCategory: 'To Do' }], P).status, 'PASS');
  });
  test('warns when open blockers are within a non-zero allowance', () => {
    const { policy } = normalizePolicy({ maxOpenBlockers: 1 });
    assert.equal(evaluateBlockers([{ key: 'A-1', priority: 'Highest', statusCategory: 'To Do' }], policy).status, 'WARN');
    const two = [{ key: 'A-1', priority: 'Highest', statusCategory: 'To Do' }, { key: 'A-2', priority: 'Highest', statusCategory: 'To Do' }];
    assert.equal(evaluateBlockers(two, policy).status, 'BLOCK');
  });
  test('failed Jira lookup fails closed', () => {
    const r = evaluateBlockers([], P, { jira: { ok: false, error: '403' } });
    assert.equal(r.status, 'BLOCK');
    assert.match(r.message, /Could not verify/);
  });
  test('failed lookup only warns when failClosed is off', () => {
    const { policy } = normalizePolicy({ failClosed: false });
    assert.equal(evaluateBlockers([], policy, { jira: { ok: false } }).status, 'WARN');
  });
  test('evidence is sorted by key for determinism', () => {
    const r = evaluateBlockers([
      { key: 'A-9', priority: 'Highest', statusCategory: 'x' },
      { key: 'A-10', priority: 'Highest', statusCategory: 'x' },
      { key: 'A-1', priority: 'Highest', statusCategory: 'x' },
    ], P);
    assert.deepEqual(r.evidence.map((e) => e.label.split(':')[0]), ['A-1', 'A-10', 'A-9']);
  });
});

describe('severity mapping', () => {
  test('explicit severity wins', () => assert.equal(normalizeSeverity({ severity: 'p2', priority: 'Highest' }), 'P2'));
  test('label sev1 maps to P1', () => assert.equal(normalizeSeverity({ labels: ['sev1'] }), 'P1'));
  test('priority Highest maps to P1, High to P2', () => {
    assert.equal(normalizeSeverity({ priority: 'Highest' }), 'P1');
    assert.equal(normalizeSeverity({ priority: 'High' }), 'P2');
  });
  test('unknown maps to null', () => assert.equal(normalizeSeverity({ priority: 'Whatever' }), null));
});

describe('Rule 2 NO_ACTIVE_INCIDENTS', () => {
  const inc = (over) => ({ key: 'OPS-1', summary: 's', statusCategory: 'In Progress', services: ['payments'], url: 'i', ...over });
  test('blocks on active P1 for the service', () => {
    assert.equal(evaluateIncidents([inc({ severity: 'P1' })], P, 'payments').status, 'BLOCK');
  });
  test('warns on active P2', () => {
    assert.equal(evaluateIncidents([inc({ severity: 'P2' })], P, 'payments').status, 'WARN');
  });
  test('ignores incidents for other services', () => {
    assert.equal(evaluateIncidents([inc({ severity: 'P1', services: ['search'] })], P, 'payments').status, 'PASS');
  });
  test('matches service:<name> labels, case-insensitive', () => {
    assert.equal(evaluateIncidents([inc({ severity: 'P1', services: ['Service:Payments'] })], P, 'payments').status, 'BLOCK');
  });
  test('with no service name, any active incident counts', () => {
    assert.equal(evaluateIncidents([inc({ severity: 'P1', services: [] })], P, null).status, 'BLOCK');
  });
  test('resolved incidents are ignored', () => {
    assert.equal(evaluateIncidents([inc({ severity: 'P1', statusCategory: 'Done' })], P, 'payments').status, 'PASS');
  });
  test('P3/P4 never block or warn', () => {
    assert.equal(evaluateIncidents([inc({ severity: 'P3' }), inc({ key: 'OPS-2', severity: 'P4' })], P, 'payments').status, 'PASS');
  });
  test('blockOnActiveP1 false downgrades P1 to WARN', () => {
    const { policy } = normalizePolicy({ blockOnActiveP1: false });
    assert.equal(evaluateIncidents([inc({ severity: 'P1' })], policy, 'payments').status, 'WARN');
  });
  test('warnOnActiveP2 false passes P2', () => {
    const { policy } = normalizePolicy({ warnOnActiveP2: false });
    assert.equal(evaluateIncidents([inc({ severity: 'P2' })], policy, 'payments').status, 'PASS');
  });
  test('severity derived from priority when not given', () => {
    assert.equal(evaluateIncidents([inc({ priority: 'Highest' })], P, 'payments').status, 'BLOCK');
  });
  test('no incident issue type on the site warns: it never passes silently', () => {
    const r = evaluateIncidents([], P, 'payments', { incidents: { ok: true, notApplicable: true } });
    assert.equal(r.status, 'WARN');
    assert.equal(r.code, 'NO_INCIDENT_TYPE');
    assert.match(r.message, /not checked/);
  });
  test('the incident check can be turned off in policy, and says so', () => {
    const { policy } = normalizePolicy({ checkIncidents: false });
    const r = evaluateIncidents([inc({ severity: 'P1' })], policy, 'payments', { incidents: { ok: false } });
    assert.equal(r.status, 'PASS');
    assert.equal(r.code, 'INCIDENT_CHECK_OFF');
    assert.match(r.message, /turned off/);
  });
  test('an incident matches the service through a component as well as a label', () => {
    assert.equal(evaluateIncidents([inc({ severity: 'P1', services: ['Payments'] })], P, 'payments').status, 'BLOCK');
  });
  test('failed incident lookup fails closed', () => {
    assert.equal(evaluateIncidents([], P, 'payments', { incidents: { ok: false, error: 'x' } }).status, 'BLOCK');
  });
});

describe('Rule 3 RUNBOOK_FRESHNESS', () => {
  test('blocks when no runbook and one is required', () => {
    assert.equal(evaluateRunbook([], P, NOW).status, 'BLOCK');
  });
  test('passes when no runbook and not required', () => {
    const { policy } = normalizePolicy({ requireRollbackRunbook: false });
    assert.equal(evaluateRunbook([], policy, NOW).status, 'PASS');
  });
  test('passes with a fresh runbook', () => {
    assert.equal(evaluateRunbook([freshDoc], P, NOW).status, 'PASS');
  });
  test('exactly maxStaleDocDays old still passes (boundary)', () => {
    assert.equal(evaluateRunbook([{ title: 'r', lastUpdated: daysAgo(30) }], P, NOW).status, 'PASS');
  });
  test('one day past the limit warns', () => {
    const r = evaluateRunbook([{ title: 'r', lastUpdated: daysAgo(31) }], P, NOW);
    assert.equal(r.status, 'WARN');
    assert.match(r.message, /31 day/);
  });
  test('age counts whole days: 30.9 days passes, 31.0 warns', () => {
    assert.equal(evaluateRunbook([{ title: 'r', lastUpdated: daysAgo(30.9) }], P, NOW).status, 'PASS');
    assert.equal(evaluateRunbook([{ title: 'r', lastUpdated: daysAgo(31.0) }], P, NOW).status, 'WARN');
  });
  test('uses the freshest of several runbooks', () => {
    const r = evaluateRunbook([{ title: 'old', lastUpdated: daysAgo(90) }, { title: 'new', lastUpdated: daysAgo(2) }], P, NOW);
    assert.equal(r.status, 'PASS');
    assert.match(r.evidence[0].label, /^new/);
  });
  test('unparseable date is treated as stale', () => {
    assert.equal(evaluateRunbook([{ title: 'r', lastUpdated: 'not a date' }], P, NOW).status, 'WARN');
  });
  test('future-dated doc counts as age 0', () => {
    assert.equal(evaluateRunbook([{ title: 'r', lastUpdated: hoursFromNow(48) }], P, NOW).status, 'PASS');
  });
  test('failed Confluence lookup fails closed', () => {
    assert.equal(evaluateRunbook([], P, NOW, { confluence: { ok: false } }).status, 'BLOCK');
  });
});

describe('Rule 4 OVERRIDE_CHECK: validity and expiry edges', () => {
  const ov = (over = {}) => ({ id: 'o1', target: 'SHIP-1', approver: 'Ana', reason: 'Hotfix approved by CAB', createdAt: daysAgo(0.5), expiresAt: hoursFromNow(4), ...over });
  test('valid override', () => assert.equal(isOverrideValid(ov(), 'SHIP-1', NOW), true));
  test('expired one millisecond ago is invalid', () => {
    assert.equal(isOverrideValid(ov({ expiresAt: new Date(Date.parse(NOW) - 1).toISOString() }), 'SHIP-1', NOW), false);
  });
  test('expiring exactly now is invalid (exclusive end)', () => {
    assert.equal(isOverrideValid(ov({ expiresAt: NOW }), 'SHIP-1', NOW), false);
  });
  test('one millisecond before expiry is valid', () => {
    assert.equal(isOverrideValid(ov({ expiresAt: new Date(Date.parse(NOW) + 1).toISOString() }), 'SHIP-1', NOW), true);
  });
  test('created in the future is invalid', () => {
    assert.equal(isOverrideValid(ov({ createdAt: hoursFromNow(1), expiresAt: hoursFromNow(5) }), 'SHIP-1', NOW), false);
  });
  test('expiry before creation is invalid', () => {
    assert.equal(isOverrideValid(ov({ createdAt: daysAgo(1), expiresAt: daysAgo(2) }), 'SHIP-1', NOW), false);
  });
  test('wrong target is invalid; target match is case-insensitive', () => {
    assert.equal(isOverrideValid(ov(), 'SHIP-2', NOW), false);
    assert.equal(isOverrideValid(ov({ target: 'ship-1' }), 'SHIP-1', NOW), true);
  });
  test('malformed dates or missing approver/reason are invalid', () => {
    assert.equal(isOverrideValid(ov({ expiresAt: 'soon' }), 'SHIP-1', NOW), false);
    assert.equal(isOverrideValid(ov({ approver: '' }), 'SHIP-1', NOW), false);
    assert.equal(isOverrideValid(ov({ reason: undefined }), 'SHIP-1', NOW), false);
    assert.equal(isOverrideValid(null, 'SHIP-1', NOW), false);
  });
  test('picks the longest-running covering override, ties by id', () => {
    const blocked = [{ rule: RULES.NO_OPEN_BLOCKERS, status: 'BLOCK', code: CODE.OPEN_BLOCKERS, evidence: [{ id: 'A-1' }] }];
    const covers = coverageFor(blocked);
    const list = [
      ov({ id: 'b', covers, expiresAt: hoursFromNow(2) }),
      ov({ id: 'c', covers, expiresAt: hoursFromNow(8) }),
      ov({ id: 'a', covers, expiresAt: hoursFromNow(8) }),
      ov({ id: 'x', covers, expiresAt: daysAgo(1) }),
      ov({ id: 'longest-but-uncovered', covers: [], expiresAt: hoursFromNow(50) }),
    ];
    assert.equal(findActiveOverride(list, 'SHIP-1', NOW, blocked).id, 'a');
  });
  test('prune drops expired and exactly-expiring overrides', () => {
    const kept = pruneOverrides([ov({ id: 'keep' }), ov({ id: 'gone', expiresAt: NOW }), ov({ id: 'old', expiresAt: daysAgo(1) })], NOW);
    assert.deepEqual(kept.map((o) => o.id), ['keep']);
  });
});

describe('buildOverride', () => {
  const COVERS = [{ rule: 'NO_OPEN_BLOCKERS', code: 'OPEN_BLOCKERS', ids: ['A-2', 'A-1'] }];
  const req = (over = {}) => ({ target: 'SHIP-1', approver: 'Ana Lead', reason: 'Hotfix for checkout outage', expiresHours: 4, now: NOW, id: 'id1', covers: COVERS, ...over });
  test('builds a time-boxed record', () => {
    const o = buildOverride(req());
    assert.equal(o.createdAt, NOW);
    assert.equal(o.expiresAt, hoursFromNow(4));
    assert.equal(o.approver, 'Ana Lead');
    assert.deepEqual(o.covers, [{ rule: 'NO_OPEN_BLOCKERS', code: 'OPEN_BLOCKERS', ids: ['A-1', 'A-2'] }]);
  });
  test('refuses when the gate is not blocked (nothing to cover)', () => {
    assert.throws(() => buildOverride(req({ covers: [] })), /not blocked/);
    assert.throws(() => buildOverride(req({ covers: undefined })), /not blocked/);
  });
  test('accepts numeric strings for hours', () => {
    assert.equal(buildOverride(req({ expiresHours: '2' })).expiresAt, hoursFromNow(2));
  });
  test('rejects hours above policy max, zero, fractional, or missing', () => {
    for (const h of [73, 0, 1.5, undefined, 'abc', -2]) {
      assert.throws(() => buildOverride(req({ expiresHours: h })), /expiresHours/);
    }
  });
  test('accepts exactly 1 and exactly maxOverrideHours; rejects one past either end', () => {
    assert.equal(buildOverride(req({ expiresHours: 1 })).expiresAt, hoursFromNow(1));
    assert.equal(buildOverride(req({ expiresHours: 72 })).expiresAt, hoursFromNow(72));
    assert.throws(() => buildOverride(req({ expiresHours: 73 })), /expiresHours/);
    assert.throws(() => buildOverride(req({ expiresHours: 0 })), /expiresHours/);
    assert.equal(buildOverride(req({ expiresHours: 4 }), { maxOverrideHours: 4 }).expiresAt, hoursFromNow(4));
  });
  test('respects a custom maxOverrideHours', () => {
    assert.throws(() => buildOverride(req({ expiresHours: 5 }), { maxOverrideHours: 4 }), /1 to 4/);
  });
  test('rejects short reason and missing approver', () => {
    assert.throws(() => buildOverride(req({ reason: 'because' })), /reason/);
    assert.throws(() => buildOverride(req({ approver: ' ' })), /approver/);
  });
  test('rejects when overrides are disabled', () => {
    assert.throws(() => buildOverride(req(), { allowOverrides: false }), /disabled/);
  });
  test('round trip: a freshly built override is valid now and invalid at expiry', () => {
    const o = buildOverride(req());
    assert.equal(isOverrideValid(o, 'SHIP-1', NOW), true);
    assert.equal(isOverrideValid(o, 'SHIP-1', o.expiresAt), false);
  });
});

const COVER_A1 = [{ rule: 'NO_OPEN_BLOCKERS', code: 'OPEN_BLOCKERS', ids: ['A-1'] }];

describe('evaluateGate aggregate', () => {
  test('clean release: PASS, score 100', () => {
    const r = evaluateGate(cleanInput());
    assert.equal(r.verdict, 'PASS');
    assert.equal(r.verdictLabel, 'PASS');
    assert.equal(r.score, 100);
    assert.deepEqual(r.failedRules, []);
    assert.deepEqual(r.warnings, []);
    assert.equal(r.rules.length, 4);
  });
  test('security blocker: BLOCK, score 60, failed rule listed with evidence link', () => {
    const r = evaluateGate(cleanInput({ issues: [{ key: 'SHIP-7', summary: 'SQLi in login', priority: 'High', labels: ['security-critical'], statusCategory: 'To Do', url: 'https://x/browse/SHIP-7' }] }));
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.score, 60);
    assert.equal(r.failedRules[0].rule, RULES.NO_OPEN_BLOCKERS);
    assert.equal(r.evidenceLinks[0].url, 'https://x/browse/SHIP-7');
  });
  test('stale runbook only: WARN, score 85', () => {
    const r = evaluateGate(cleanInput({ docs: [{ title: 'rb', lastUpdated: daysAgo(45), url: 'd' }] }));
    assert.equal(r.verdict, 'WARN');
    assert.equal(r.score, 85);
    assert.equal(r.warnings[0].rule, RULES.RUNBOOK_FRESHNESS);
  });
  test('BLOCK beats WARN, score floors at 0', () => {
    const r = evaluateGate(cleanInput({
      issues: [{ key: 'A-1', priority: 'Highest', statusCategory: 'x' }],
      incidents: [{ key: 'O-1', severity: 'P1', services: ['payments'], statusCategory: 'x' }],
      docs: [],
    }));
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.score, 0);
    assert.equal(r.failedRules.length, 3);
  });
  test('valid override turns BLOCK into PASS (OVERRIDDEN) but keeps raw verdict, score and failures', () => {
    const r = evaluateGate(cleanInput({
      issues: [{ key: 'A-1', priority: 'Highest', statusCategory: 'x' }],
      overrides: [{ id: 'o1', target: 'SHIP-1', approver: 'Ana', reason: 'CAB approved hotfix', createdAt: daysAgo(0.1), expiresAt: hoursFromNow(2), covers: COVER_A1 }],
    }));
    assert.equal(r.verdict, 'PASS');
    assert.equal(r.verdictLabel, 'PASS (OVERRIDDEN)');
    assert.equal(r.rawVerdict, 'BLOCK');
    assert.equal(r.score, 60);
    assert.equal(r.failedRules.length, 1);
    assert.equal(r.override.approver, 'Ana');
    assert.equal(r.override.expiresAt, hoursFromNow(2));
    assert.equal(r.override.recordedBy, null);
    assert.match(r.rules.find((x) => x.rule === RULES.OVERRIDE_CHECK).message, /Ana/);
  });
  test('expired override does not apply', () => {
    const r = evaluateGate(cleanInput({
      issues: [{ key: 'A-1', priority: 'Highest', statusCategory: 'x' }],
      overrides: [{ id: 'o1', target: 'SHIP-1', approver: 'Ana', reason: 'CAB approved hotfix', createdAt: daysAgo(2), expiresAt: daysAgo(1), covers: COVER_A1 }],
    }));
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.override, null);
  });
  test('override for another target does not apply', () => {
    const r = evaluateGate(cleanInput({
      issues: [{ key: 'A-1', priority: 'Highest', statusCategory: 'x' }],
      overrides: [{ id: 'o1', target: 'SHIP-2', approver: 'Ana', reason: 'CAB approved hotfix', createdAt: daysAgo(0.1), expiresAt: hoursFromNow(2), covers: COVER_A1 }],
    }));
    assert.equal(r.verdict, 'BLOCK');
  });
  test('allowOverrides false ignores stored overrides', () => {
    const r = evaluateGate(cleanInput({
      policy: { allowOverrides: false },
      issues: [{ key: 'A-1', priority: 'Highest', statusCategory: 'x' }],
      overrides: [{ id: 'o1', target: 'SHIP-1', approver: 'Ana', reason: 'CAB approved hotfix', createdAt: daysAgo(0.1), expiresAt: hoursFromNow(2), covers: COVER_A1 }],
    }));
    assert.equal(r.verdict, 'BLOCK');
  });
  test('override on a passing gate is not flagged as overridden', () => {
    const r = evaluateGate(cleanInput({
      overrides: [{ id: 'o1', target: 'SHIP-1', approver: 'Ana', reason: 'CAB approved hotfix', createdAt: daysAgo(0.1), expiresAt: hoursFromNow(2), covers: COVER_A1 }],
    }));
    assert.equal(r.verdictLabel, 'PASS');
    assert.equal(r.override, null);
  });
  test('invalid stored policy surfaces as a warning without changing the verdict', () => {
    const r = evaluateGate(cleanInput({ policy: { maxStaleDocDays: 'thirty' } }));
    assert.equal(r.verdict, 'PASS');
    assert.equal(r.warnings[0].rule, 'POLICY_CONFIG');
  });
  test('deterministic: same input gives identical output, input order does not matter', () => {
    const issues = [{ key: 'A-2', priority: 'Highest', statusCategory: 'x', url: '2' }, { key: 'A-1', priority: 'Highest', statusCategory: 'x', url: '1' }];
    const a = evaluateGate(cleanInput({ issues }));
    const b = evaluateGate(cleanInput({ issues: [...issues].reverse() }));
    assert.deepEqual(a, b);
  });
  test('requires a valid clock', () => {
    assert.throws(() => evaluateGate(cleanInput({ now: 'nope' })), /now/);
  });
  test('scoreFor clamps', () => {
    assert.equal(scoreFor([{ status: 'BLOCK' }, { status: 'BLOCK' }, { status: 'BLOCK' }]), 0);
    assert.equal(scoreFor([]), 100);
  });
});

describe('override coverage: an override never excuses a new failure', () => {
  const A1 = { key: 'A-1', priority: 'Highest', statusCategory: 'x' };
  const A2 = { key: 'A-2', priority: 'Highest', statusCategory: 'x' };
  const ovr = (covers) => ({ id: 'o1', target: 'SHIP-1', approver: 'Ana', reason: 'CAB approved hotfix', createdAt: daysAgo(0.1), expiresAt: hoursFromNow(2), covers });

  test('covers the same blocker it was approved for', () => {
    assert.equal(evaluateGate(cleanInput({ issues: [A1], overrides: [ovr(COVER_A1)] })).verdictLabel, 'PASS (OVERRIDDEN)');
  });
  test('a second blocker appearing later is not covered', () => {
    const r = evaluateGate(cleanInput({ issues: [A1, A2], overrides: [ovr(COVER_A1)] }));
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.override, null);
    assert.match(r.rules.find((x) => x.rule === RULES.OVERRIDE_CHECK).message, /does not cover/);
  });
  test('still covers when one of the approved blockers is fixed', () => {
    const covers = [{ rule: 'NO_OPEN_BLOCKERS', code: 'OPEN_BLOCKERS', ids: ['A-1', 'A-2'] }];
    assert.equal(evaluateGate(cleanInput({ issues: [A2], overrides: [ovr(covers)] })).verdictLabel, 'PASS (OVERRIDDEN)');
  });
  test('a new P1 incident is not covered by a blocker override', () => {
    const r = evaluateGate(cleanInput({
      issues: [A1],
      incidents: [{ key: 'O-1', severity: 'P1', services: ['payments'], statusCategory: 'x' }],
      overrides: [ovr(COVER_A1)],
    }));
    assert.equal(r.verdict, 'BLOCK');
  });
  test('an unreadable source can never be overridden, whatever the override claims to cover', () => {
    const claims = [
      [{ rule: 'NO_OPEN_BLOCKERS', code: 'SOURCE_UNAVAILABLE', ids: [] }],
      COVER_A1,
    ];
    for (const covers of claims) {
      const r = evaluateGate(cleanInput({ sources: { jira: { ok: false, error: '503' } }, overrides: [ovr(covers)] }));
      assert.equal(r.verdict, 'BLOCK');
      assert.equal(r.override, null);
      assert.match(r.rules.find((x) => x.rule === RULES.OVERRIDE_CHECK).message, /never cover/);
    }
  });
  test('coverageFor leaves unreadable sources out, so such an override cannot even be built', () => {
    const r = evaluateGate(cleanInput({ sources: { jira: { ok: false }, confluence: { ok: false } } }));
    assert.equal(r.verdict, 'BLOCK');
    assert.deepEqual(coverageFor(r.rules), []);
    assert.throws(() => buildOverride({ target: 'SHIP-1', approver: 'Ana', reason: 'CAB approved hotfix', expiresHours: 1, now: NOW, id: 'x', covers: coverageFor(r.rules) }), /nothing to override/);
  });
  test('coverage is per rule: an override for blockers does not excuse a missing runbook', () => {
    const r = evaluateGate(cleanInput({ docs: [], overrides: [ovr(COVER_A1)] }));
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.override, null);
  });
  test('coverage is per reason: same rule, different reason code is not covered', () => {
    const blocking = [{ rule: 'NO_ACTIVE_INCIDENTS', status: 'BLOCK', code: 'ACTIVE_P1', evidence: [] }];
    assert.equal(overrideCovers(ovr([{ rule: 'NO_ACTIVE_INCIDENTS', code: 'ACTIVE_P2', ids: [] }]), blocking), false);
    assert.equal(overrideCovers(ovr([{ rule: 'NO_OPEN_BLOCKERS', code: 'ACTIVE_P1', ids: [] }]), blocking), false);
    assert.equal(overrideCovers(ovr([{ rule: 'NO_ACTIVE_INCIDENTS', code: 'ACTIVE_P1', ids: [] }]), blocking), true);
  });
  test('a missing-runbook override does not cover blockers', () => {
    const covers = [{ rule: 'RUNBOOK_FRESHNESS', code: 'NO_RUNBOOK', ids: [] }];
    assert.equal(evaluateGate(cleanInput({ docs: [], overrides: [ovr(covers)] })).verdictLabel, 'PASS (OVERRIDDEN)');
    assert.equal(evaluateGate(cleanInput({ docs: [], issues: [A1], overrides: [ovr(covers)] })).verdict, 'BLOCK');
  });
  test('an override with no or malformed covers excuses nothing', () => {
    for (const covers of [undefined, null, [], 'all', [{ rule: 'NO_OPEN_BLOCKERS' }], [null]]) {
      assert.equal(evaluateGate(cleanInput({ issues: [A1], overrides: [ovr(covers)] })).verdict, 'BLOCK');
    }
  });
  test('a raw WARN is never relabelled by an override on file', () => {
    const r = evaluateGate(cleanInput({ docs: [{ id: 'd', title: 'rb', lastUpdated: daysAgo(45) }], overrides: [ovr(COVER_A1)] }));
    assert.equal(r.verdict, 'WARN');
    assert.equal(r.verdictLabel, 'WARN');
    assert.equal(r.override, null);
  });
  test('coverageFor lists only blocking results, ids sorted', () => {
    const r = evaluateGate(cleanInput({ issues: [A2, A1], docs: [{ id: 'd', title: 'rb', lastUpdated: daysAgo(45) }] }));
    assert.deepEqual(coverageFor(r.rules), [{ rule: 'NO_OPEN_BLOCKERS', code: 'OPEN_BLOCKERS', ids: ['A-1', 'A-2'] }]);
  });
  test('overrideCovers is false when nothing is blocking', () => {
    assert.equal(overrideCovers(ovr(COVER_A1), [{ rule: 'NO_OPEN_BLOCKERS', status: 'PASS', code: 'OK', evidence: [] }]), false);
  });
  test('every rule result carries a reason code', () => {
    const r = evaluateGate(cleanInput({ issues: [A1], docs: [] }));
    assert.deepEqual(r.rules.map((x) => x.code), ['OPEN_BLOCKERS', 'OK', 'NO_RUNBOOK', 'OK']);
  });
});

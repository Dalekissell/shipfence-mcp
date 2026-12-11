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
  evaluateFreeze,
  evaluateReleaseScope,
  NEVER_COVERABLE,
  ENGINE_VERSION,
  overrideRefusal,
  releaseName,
  RELEASE_NAME_MAX,
} from '../src/policy/engine.js';
import { readFileSync } from 'node:fs';
import { normalizePolicy, DEFAULT_POLICY, LIMITS, FAIL_CLOSED_KEYS } from '../src/policy/defaults.js';
import { V1_SITUATIONS, asVersion1 } from './fixtures/v1-situations.js';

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
  test('the evidence id is the page id, and a page with no id never gets its title as an id', () => {
    const withId = evaluateRunbook([{ id: '9001', title: 'MARKER-TITLE runbook', lastUpdated: daysAgo(1) }], P, NOW);
    assert.equal(withId.evidence[0].id, '9001');
    for (const id of [undefined, null]) {
      const noId = evaluateRunbook([{ id, title: 'MARKER-TITLE runbook', lastUpdated: daysAgo(1) }], P, NOW);
      assert.equal(noId.evidence[0].id, 'runbook');
      assert.doesNotMatch(JSON.stringify({ id: noId.evidence[0].id, safeLabel: noId.evidence[0].safeLabel, message: noId.message }), /MARKER/);
    }
  });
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
    assert.equal(r.rules.length, 6);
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
    assert.deepEqual(r.rules.map((x) => x.code), ['OPEN_BLOCKERS', 'OK', 'NO_RUNBOOK', 'OK', 'RELEASE_SCOPE_NOT_CHECKED', 'OK']);
  });
});

// ---------------------------------------------------------------------------
// Engine version 2
// ---------------------------------------------------------------------------
const win = (id, from, to, name = `Freeze ${id}`) => ({ id, name, from, to });
const HOLIDAY = win('holiday', '2026-12-10T12:00:00.000Z', '2026-12-12T00:00:00.000Z', 'Holiday freeze');
const AUDIT = win('audit', '2026-12-10T00:00:00.000Z', '2026-12-11T00:00:00.000Z', 'Audit freeze');
const freezeRule = (r) => r.rules.find((x) => x.rule === RULES.CHANGE_FREEZE);
const scopeRule = (r) => r.rules.find((x) => x.rule === RULES.RELEASE_SCOPE_COMPLETE);
const overrideRule = (r) => r.rules.find((x) => x.rule === RULES.OVERRIDE_CHECK);
const cover = (covers) => ({ id: 'o2', target: 'SHIP-1', approver: 'Ana', reason: 'CAB approved hotfix', createdAt: hoursFromNow(-1), expiresAt: hoursFromNow(4), covers });

describe('engine version 2 keeps every version 1 result', () => {
  const golden = JSON.parse(readFileSync(new URL('./fixtures/engine-v1-results.json', import.meta.url), 'utf8'));
  test('the stored version 1 results cover every situation', () => {
    assert.deepEqual(Object.keys(golden), V1_SITUATIONS.map((s) => s.name));
    assert.ok(V1_SITUATIONS.length >= 30);
  });
  for (const { name, input } of V1_SITUATIONS) {
    test(`byte-identical: ${name}`, () => {
      const now = evaluateGate(input);
      assert.equal(JSON.stringify(asVersion1(now)), JSON.stringify(golden[name]));
      // The two new rules add nothing to a default policy: they pass, with no evidence.
      assert.deepEqual([freezeRule(now).status, freezeRule(now).code, freezeRule(now).evidence], ['PASS', 'OK', []]);
      assert.deepEqual([scopeRule(now).status, scopeRule(now).code, scopeRule(now).evidence], ['PASS', 'RELEASE_SCOPE_NOT_CHECKED', []]);
    });
  }
  test('rule order is fixed: blockers, incidents, runbook, freeze, release scope, override check', () => {
    const order = ['NO_OPEN_BLOCKERS', 'NO_ACTIVE_INCIDENTS', 'RUNBOOK_FRESHNESS', 'CHANGE_FREEZE', 'RELEASE_SCOPE_COMPLETE', 'OVERRIDE_CHECK'];
    assert.deepEqual(evaluateGate(cleanInput()).rules.map((x) => x.rule), order);
    assert.deepEqual(Object.values(RULES), order);
    assert.equal(ENGINE_VERSION, 2);
  });
  test('every evidence item says what it is', () => {
    const r = evaluateGate(cleanInput({
      releaseTag: 'v1',
      policy: { freezeWindows: [HOLIDAY], maxUnfinishedIssues: 0 },
      issues: [{ key: 'A-1', priority: 'Highest', fixVersions: ['v1'], statusCategory: 'new' }],
      incidents: [{ key: 'OPS-1', severity: 'P1', services: ['payments'], statusCategory: 'new' }],
    }));
    assert.deepEqual(r.rules.map((x) => x.evidence.map((e) => e.kind)), [['issue'], ['issue'], ['page'], ['window'], ['issue'], []]);
  });
});

describe('freeze window validation', () => {
  const valid = (windows) => normalizePolicy({ freezeWindows: windows }).invalid.length === 0;
  const many = (n) => Array.from({ length: n }, (_, i) => win(`w-${i}`, '2026-12-20T00:00:00Z', '2026-12-21T00:00:00Z'));

  test('a valid list is kept, with instants stored in one spelling', () => {
    const { policy, invalid, blocking } = normalizePolicy({ freezeWindows: [win('a', '2026-12-20T09:30Z', '2026-12-21T00:00:00Z', 'Holiday freeze')] });
    assert.deepEqual(invalid, []);
    assert.deepEqual(blocking, []);
    assert.deepEqual(policy.freezeWindows, [{ id: 'a', name: 'Holiday freeze', from: '2026-12-20T09:30:00.000Z', to: '2026-12-21T00:00:00.000Z' }]);
  });
  test('the list may hold 20 windows and not 21', () => {
    assert.equal(LIMITS.freezeWindows, 20);
    assert.equal(valid(many(20)), true);
    assert.equal(valid(many(21)), false);
  });
  test('duplicate ids are rejected', () => {
    assert.equal(valid([win('a', '2026-12-20T00:00:00Z', '2026-12-21T00:00:00Z'), win('a', '2027-01-01T00:00:00Z', '2027-01-02T00:00:00Z')]), false);
  });
  test('from must be before to, and a window lasts 366 days at most', () => {
    assert.equal(valid([win('a', '2026-12-20T00:00:00Z', '2026-12-20T00:00:00Z')]), false);
    assert.equal(valid([win('a', '2026-12-21T00:00:00Z', '2026-12-20T00:00:00Z')]), false);
    assert.equal(valid([win('a', '2026-01-01T00:00:00Z', '2027-01-02T00:00:00Z')]), true); // 366 days
    assert.equal(valid([win('a', '2026-01-01T00:00:00Z', '2027-01-02T00:00:01Z')]), false);
  });
  test('times must be UTC instants: offsets, local times, bare dates and garbage are rejected', () => {
    const ok = '2026-12-21T00:00:00Z';
    for (const bad of ['2026-12-20T00:00:00+02:00', '2026-12-20T00:00:00', '2026-12-20', '2026-12-20 00:00:00Z', '2026-02-30T00:00:00Z', '2026-13-01T00:00:00Z', '2026-12-20T24:00:00Z', 'tomorrow', '', null, undefined, 1797724800000, new Date('2026-12-20T00:00:00Z'), ['2026-12-20T00:00:00Z']]) {
      assert.equal(valid([win('a', bad, ok)]), false, `from ${String(bad)}`);
      assert.equal(valid([win('a', '2026-01-01T00:00:00Z', bad)]), false, `to ${String(bad)}`);
    }
  });
  test('times are UTC instants ending in Z: an offset is rejected, +00:00 and -00:00 included', () => {
    const at = (from, to = '2026-12-21T00:00:00Z') => valid([win('a', from, to)]);
    assert.equal(at('2026-12-20T00:00:00Z'), true);
    for (const offset of ['+00:00', '-00:00', '+0000', '+00', '+01:00', '-05:00', ' Z', 'z', '']) {
      assert.equal(at(`2026-12-20T00:00:00${offset}`), false, `from ${offset}`);
      assert.equal(at('2026-12-20T00:00:00Z', `2026-12-21T00:00:00${offset}`), false, `to ${offset}`);
    }
    assert.deepEqual(normalizePolicy({ freezeWindows: [win('a', '2026-12-20T00:00:00+00:00', '2026-12-21T00:00:00Z')] }).blocking, ['freezeWindows']);
  });
  test('ids and names are limited to their character sets and lengths', () => {
    const w = (over) => [{ ...win('a', '2026-12-20T00:00:00Z', '2026-12-21T00:00:00Z'), ...over }];
    for (const id of ['', 'A', 'has space', 'ünï', 'x'.repeat(33), 5, null]) assert.equal(valid(w({ id })), false, `id ${String(id)}`);
    assert.equal(valid(w({ id: 'x'.repeat(32) })), true);
    for (const name of ['', ' lead', 'semi;colon', '"quoted"', '<b>', 'x'.repeat(61), 7, null]) assert.equal(valid(w({ name })), false, `name ${String(name)}`);
    assert.equal(valid(w({ name: 'Q4 audit - EU_west v2.1' })), true);
    assert.equal(valid(w({ name: 'x'.repeat(60) })), true);
  });
  test('a window is exactly four fields: a missing or an extra one is rejected, never dropped', () => {
    const base = win('a', '2026-12-20T00:00:00Z', '2026-12-21T00:00:00Z');
    assert.equal(valid([{ ...base, effect: 'warn' }]), false);
    assert.equal(valid([{ ...base, projectKeys: ['SHIP'] }]), false);
    assert.equal(valid([{ id: 'a', name: 'A', from: base.from }]), false);
    for (const bad of [null, 'a', 3, [[base]], [null], ['a'], { 0: base }]) assert.equal(valid(bad), false, JSON.stringify(bad));
  });
  test('the unfinished-work limit is null or a whole number from 0 to 1000', () => {
    for (const ok of [null, 0, 1, 1000]) assert.deepEqual(normalizePolicy({ maxUnfinishedIssues: ok }).invalid, [], String(ok));
    for (const bad of [-1, 1001, 1.5, '5', '', false, [], {}, NaN, Infinity, undefined]) {
      assert.deepEqual(normalizePolicy({ maxUnfinishedIssues: bad }).invalid, ['maxUnfinishedIssues'], String(bad));
    }
  });
  test('defaults leave both new rules off', () => {
    assert.deepEqual(DEFAULT_POLICY.freezeWindows, []);
    assert.equal(DEFAULT_POLICY.maxUnfinishedIssues, null);
    assert.deepEqual([...FAIL_CLOSED_KEYS], ['freezeWindows', 'maxUnfinishedIssues']);
  });
  test('a returned policy holds copies of the windows', () => {
    const stored = { freezeWindows: [win('a', '2026-12-20T00:00:00Z', '2026-12-21T00:00:00Z')] };
    const { policy } = normalizePolicy(stored);
    policy.freezeWindows[0].to = '2020-01-01T00:00:00.000Z';
    policy.freezeWindows.push({});
    assert.equal(stored.freezeWindows.length, 1);
    assert.equal(stored.freezeWindows[0].to, '2026-12-21T00:00:00Z');
  });
});

describe('Rule 4 CHANGE_FREEZE', () => {
  const at = (now, windows) => evaluateGate(cleanInput({ now, policy: { freezeWindows: windows } }));
  const W = win('w', '2026-12-20T00:00:00.000Z', '2026-12-22T00:00:00.000Z', 'Holiday freeze');

  test('the start instant is inside the window', () => {
    assert.equal(freezeRule(at('2026-12-19T23:59:59.999Z', [W])).status, 'PASS');
    const r = at('2026-12-20T00:00:00.000Z', [W]);
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(freezeRule(r).code, 'FREEZE_ACTIVE');
  });
  test('the end instant is outside the window', () => {
    assert.equal(freezeRule(at('2026-12-21T23:59:59.999Z', [W])).status, 'BLOCK');
    const r = at('2026-12-22T00:00:00.000Z', [W]);
    assert.equal(freezeRule(r).status, 'PASS');
    assert.equal(r.verdict, 'PASS');
    assert.equal(freezeRule(at('2026-12-22T00:00:00.001Z', [W])).status, 'PASS');
  });
  test('an active freeze blocks with the fixed penalty and names the window and its end in UTC', () => {
    const r = at('2026-12-20T10:00:00.000Z', [W]);
    assert.equal(r.score, 60);
    assert.deepEqual(r.failedRules, [{ rule: 'CHANGE_FREEZE', message: 'Change freeze "Holiday freeze" is active until 2026-12-22 00:00 UTC.' }]);
    assert.deepEqual(freezeRule(r).evidence, [{ kind: 'window', id: 'w', safeLabel: 'w', label: 'Holiday freeze (until 2026-12-22 00:00 UTC)', url: null }]);
    assert.deepEqual(r.evidenceLinks.filter((l) => l.rule === 'CHANGE_FREEZE'), []); // a window has no link
  });
  test('two overlapping windows: one evidence item each, in id order whatever the stored order', () => {
    const r = evaluateGate(cleanInput({ policy: { freezeWindows: [HOLIDAY, AUDIT] } }));
    assert.deepEqual(freezeRule(r).evidence.map((e) => e.id), ['audit', 'holiday']);
    assert.match(freezeRule(r).message, /^2 change freezes are active: "Audit freeze" until 2026-12-11 00:00 UTC; "Holiday freeze" until 2026-12-12 00:00 UTC\.$/);
    assert.equal(r.score, 60); // one rule, one penalty
  });
  test('only active windows are evidence: ended and upcoming ones are not', () => {
    const ended = win('ended', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z');
    const later = win('later', '2027-03-01T00:00:00Z', '2027-03-02T00:00:00Z');
    const r = evaluateGate(cleanInput({ policy: { freezeWindows: [ended, HOLIDAY, later] } }));
    assert.deepEqual(freezeRule(r).evidence.map((e) => e.id), ['holiday']);
  });
  test('no active window passes; the message names the next window only if it starts within 7 days', () => {
    const soon = win('soon', '2026-12-17T12:00:00.000Z', '2026-12-18T00:00:00Z', 'Launch freeze');
    const sooner = win('sooner', '2026-12-11T00:00:00Z', '2026-12-11T06:00:00Z', 'Audit freeze');
    const far = win('far', '2026-12-17T12:00:00.001Z', '2026-12-18T00:00:00Z');
    assert.equal(freezeRule(evaluateGate(cleanInput())).message, 'No change freeze is active.');
    assert.equal(freezeRule(evaluateGate(cleanInput({ policy: { freezeWindows: [far] } }))).message, 'No change freeze is active.');
    assert.equal(freezeRule(evaluateGate(cleanInput({ policy: { freezeWindows: [soon] } }))).message, 'No change freeze is active. Next: "Launch freeze" starts 2026-12-17 12:00 UTC.');
    const r = evaluateGate(cleanInput({ policy: { freezeWindows: [soon, far, sooner] } }));
    assert.match(freezeRule(r).message, /Next: "Audit freeze" starts 2026-12-11 00:00 UTC\.$/);
    assert.equal(r.verdict, 'PASS');
    assert.equal(r.score, 100);
  });
  test('the caller supplies the clock: the same policy gives a different answer at a different now', () => {
    assert.equal(at('2026-12-20T10:00:00.000Z', [W]).verdict, 'BLOCK');
    assert.equal(at('2026-12-23T10:00:00.000Z', [W]).verdict, 'PASS');
    assert.equal(at(new Date('2026-12-20T10:00:00.000Z'), [W]).verdict, 'BLOCK');
    assert.equal(at(Date.parse('2026-12-20T10:00:00.000Z'), [W]).verdict, 'BLOCK');
  });
  test('called directly with raw windows that cannot be read, the rule blocks instead of reading them as inactive', () => {
    for (const windows of [[{ id: 'a', name: 'A', from: 'soon', to: 'later' }], [null], 'none', undefined]) {
      const r = evaluateFreeze({ freezeWindows: windows }, NOW);
      assert.deepEqual([r.status, r.code], ['BLOCK', 'POLICY_INVALID'], JSON.stringify(windows));
    }
  });
});

describe('CHANGE_FREEZE and overrides', () => {
  const COVER_HOLIDAY = [{ rule: 'CHANGE_FREEZE', code: 'FREEZE_ACTIVE', ids: ['holiday'] }];

  test('an active freeze can be overridden: coverage is bound to the window ids', () => {
    const blocked = evaluateGate(cleanInput({ policy: { freezeWindows: [HOLIDAY] } }));
    assert.equal(blocked.canOverride, true);
    assert.deepEqual(coverageFor(blocked.rules), COVER_HOLIDAY);
    const r = evaluateGate(cleanInput({ policy: { freezeWindows: [HOLIDAY] }, overrides: [cover(COVER_HOLIDAY)] }));
    assert.equal(r.verdictLabel, 'PASS (OVERRIDDEN)');
    assert.equal(r.rawVerdict, 'BLOCK');
    assert.equal(r.canOverride, false);
  });
  test('an override for window A does not cover window B', () => {
    const onlyB = evaluateGate(cleanInput({ policy: { freezeWindows: [AUDIT] }, overrides: [cover(COVER_HOLIDAY)] }));
    assert.equal(onlyB.verdict, 'BLOCK');
    assert.equal(onlyB.override, null);
    assert.match(overrideRule(onlyB).message, /does not cover/);
    const both = evaluateGate(cleanInput({ policy: { freezeWindows: [HOLIDAY, AUDIT] }, overrides: [cover(COVER_HOLIDAY)] }));
    assert.equal(both.verdict, 'BLOCK');
    assert.equal(both.canOverride, true); // a new override, for both windows, can be recorded
  });
  test('an override for both windows still covers when one of them ends', () => {
    const covers = [{ rule: 'CHANGE_FREEZE', code: 'FREEZE_ACTIVE', ids: ['audit', 'holiday'] }];
    assert.equal(evaluateGate(cleanInput({ policy: { freezeWindows: [HOLIDAY, AUDIT] }, overrides: [cover(covers)] })).verdictLabel, 'PASS (OVERRIDDEN)');
    assert.equal(evaluateGate(cleanInput({ policy: { freezeWindows: [HOLIDAY] }, overrides: [cover(covers)] })).verdictLabel, 'PASS (OVERRIDDEN)');
  });
  test('a freeze override excuses nothing else: a blocker still blocks', () => {
    const r = evaluateGate(cleanInput({ policy: { freezeWindows: [HOLIDAY] }, issues: [{ key: 'A-1', priority: 'Highest', statusCategory: 'new' }], overrides: [cover(COVER_HOLIDAY)] }));
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.score, 20);
  });
  test('a blocker override does not excuse a freeze, even when an issue key equals nothing in it', () => {
    const covers = [{ rule: 'NO_OPEN_BLOCKERS', code: 'OPEN_BLOCKERS', ids: ['holiday'] }, { rule: 'CHANGE_FREEZE', code: 'OPEN_BLOCKERS', ids: ['holiday'] }];
    assert.equal(evaluateGate(cleanInput({ policy: { freezeWindows: [HOLIDAY] }, overrides: [cover(covers)] })).verdict, 'BLOCK');
  });
});

describe('Rule 5 RELEASE_SCOPE_COMPLETE', () => {
  const inV1 = (key, over = {}) => ({ key, summary: `${key} summary`, priority: 'Medium', labels: [], fixVersions: ['v1'], statusCategory: 'new', url: `https://x/browse/${key}`, ...over });
  const run = (limit, issues, over = {}) => evaluateGate(cleanInput({ releaseTag: 'v1', policy: { maxUnfinishedIssues: limit }, issues, ...over }));

  test('rule off (the default): not checked, with its own code, whatever is open', () => {
    const r = evaluateGate(cleanInput({ releaseTag: 'v1', issues: [inV1('A-1'), inV1('A-2')] }));
    assert.deepEqual([scopeRule(r).status, scopeRule(r).code], ['PASS', 'RELEASE_SCOPE_NOT_CHECKED']);
    assert.match(scopeRule(r).message, /^Not checked: no unfinished-work limit is set/);
    assert.equal(r.verdict, 'PASS');
  });
  test('no release in scope: not checked, even with a limit of 0', () => {
    const r = evaluateGate(cleanInput({ policy: { maxUnfinishedIssues: 0 }, issues: [inV1('A-1')] }));
    assert.deepEqual([scopeRule(r).status, scopeRule(r).code], ['PASS', 'RELEASE_SCOPE_NOT_CHECKED']);
    assert.match(scopeRule(r).message, /^Not checked: this gate has no release in scope/);
    for (const releaseTag of [null, undefined, '']) {
      assert.equal(scopeRule(evaluateGate(cleanInput({ releaseTag, policy: { maxUnfinishedIssues: 0 }, issues: [inV1('A-1')] }))).code, 'RELEASE_SCOPE_NOT_CHECKED');
    }
  });
  test('over the limit blocks, with the issue keys as evidence', () => {
    const r = run(1, [inV1('A-2'), inV1('A-1')]);
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.score, 60);
    assert.deepEqual([scopeRule(r).status, scopeRule(r).code], ['BLOCK', 'UNFINISHED_WORK']);
    assert.equal(scopeRule(r).message, '2 unfinished issue(s) in release "v1"; policy allows 1.');
    assert.deepEqual(scopeRule(r).evidence.map((e) => [e.kind, e.id, e.safeLabel, e.label]), [
      ['issue', 'A-1', 'A-1', 'A-1: A-1 summary'],
      ['issue', 'A-2', 'A-2', 'A-2: A-2 summary'],
    ]);
  });
  test('at the limit passes; one more blocks', () => {
    assert.equal(scopeRule(run(2, [inV1('A-1'), inV1('A-2')])).status, 'PASS');
    assert.equal(scopeRule(run(2, [inV1('A-1'), inV1('A-2')])).code, 'OK');
    assert.equal(scopeRule(run(2, [inV1('A-1'), inV1('A-2'), inV1('A-3')])).status, 'BLOCK');
    assert.equal(scopeRule(run(0, [])).status, 'PASS');
    assert.equal(scopeRule(run(0, [inV1('A-1')])).status, 'BLOCK');
  });
  test('counts only issues that carry the fix version: linked-only issues do not count', () => {
    const linkedOnly = inV1('OTHER-9', { fixVersions: [] });
    const otherRelease = inV1('A-7', { fixVersions: ['v2'] });
    const noField = { key: 'A-8', statusCategory: 'new' };
    const r = run(1, [inV1('A-1'), linkedOnly, otherRelease, noField]);
    assert.equal(scopeRule(r).status, 'PASS');
    assert.equal(scopeRule(r).message, '1 unfinished issue(s) in release "v1", within the limit of 1.');
    assert.deepEqual(scopeRule(run(0, [inV1('A-1'), linkedOnly, otherRelease, noField])).evidence.map((e) => e.id), ['A-1']);
  });
  test('finished issues do not count; an issue in several releases does; the name match ignores case', () => {
    const r = run(0, [inV1('A-1', { statusCategory: 'done' }), inV1('A-2', { fixVersions: ['v0', 'V1 '] })]);
    assert.deepEqual(scopeRule(r).evidence.map((e) => e.id), ['A-2']);
    assert.equal(scopeRule(run(0, [inV1('A-1', { statusCategory: 'Done' })])).status, 'PASS');
  });
  test('the gated issue is left out by its whole key: A-1 does not hide A-10, and A-10 does not hide A-1', () => {
    const both = [inV1('A-1'), inV1('A-10')];
    const gatedA1 = run(0, both, { gatedIssueKey: 'A-1' });
    assert.deepEqual([scopeRule(gatedA1).status, scopeRule(gatedA1).code], ['BLOCK', 'UNFINISHED_WORK']);
    assert.deepEqual(scopeRule(gatedA1).evidence.map((e) => e.id), ['A-10']);
    const gatedA10 = run(0, both, { gatedIssueKey: 'A-10' });
    assert.deepEqual([scopeRule(gatedA10).status, scopeRule(gatedA10).code], ['BLOCK', 'UNFINISHED_WORK']);
    assert.deepEqual(scopeRule(gatedA10).evidence.map((e) => e.id), ['A-1']);
    // Neither a longer nor a shorter key than any open issue hides anything.
    assert.deepEqual(scopeRule(run(0, both, { gatedIssueKey: 'A-100' })).evidence.map((e) => e.id), ['A-1', 'A-10']);
    assert.deepEqual(scopeRule(run(0, both, { gatedIssueKey: 'A-' })).evidence.map((e) => e.id), ['A-1', 'A-10']);
  });
  test('a fix version counts only on a full-name match: v1 does not count v1.1, and v1.1 does not count v1', () => {
    const onV11 = inV1('A-1', { fixVersions: ['v1.1'] });
    const forV1 = run(0, [onV11]);
    assert.deepEqual([scopeRule(forV1).status, scopeRule(forV1).code], ['PASS', 'OK']);
    assert.equal(scopeRule(forV1).message, '0 unfinished issue(s) in release "v1", within the limit of 0.');
    const forV11 = evaluateGate(cleanInput({ releaseTag: 'v1.1', policy: { maxUnfinishedIssues: 0 }, issues: [inV1('A-2')] }));
    assert.deepEqual([scopeRule(forV11).status, scopeRule(forV11).code], ['PASS', 'OK']);
    assert.equal(scopeRule(forV11).message, '0 unfinished issue(s) in release "v1.1", within the limit of 0.');
    // Each still counts its own.
    assert.deepEqual(scopeRule(run(0, [onV11, inV1('A-2')])).evidence.map((e) => e.id), ['A-2']);
    for (const near of ['v', 'v10', '1', ' v1x', 'v1-', 'xv1']) assert.equal(scopeRule(run(0, [inV1('A-1', { fixVersions: [near] })])).code, 'OK', near);
  });
  test('a release name is cleaned the same way on both sides, capped at 255 characters, and never empty in a message', () => {
    assert.equal(RELEASE_NAME_MAX, 255);
    assert.equal(releaseName('  2.0 (hotfix) "q" \\ x  '), '2.0 (hotfix) "q" \\ x');
    assert.equal(releaseName('v\u00001\u0007\n.\u007f\u009f2\u2028\u202e\u2066'), 'v1.2');
    assert.equal(releaseName('x'.repeat(300)).length, 255);
    assert.equal([...releaseName('\u{1F680}'.repeat(300))].length, 255); // never half a character
    for (const none of ['', '   ', '\u0000\u0001', '\n\t', null, undefined, 5, ['v1'], { name: 'v1' }]) assert.equal(releaseName(none), '', JSON.stringify(none));

    const name = '2.0 (hotfix) "q" \\ x';
    const r = evaluateGate(cleanInput({ releaseTag: name, policy: { maxUnfinishedIssues: 0 }, issues: [inV1('A-1', { fixVersions: [name.toUpperCase()] }), inV1('A-2', { fixVersions: ['2.0'] })] }));
    assert.equal(scopeRule(r).message, `1 unfinished issue(s) in release "${name}"; policy allows 0.`);
    assert.deepEqual(scopeRule(r).evidence.map((e) => e.id), ['A-1']);

    const long = `${'r'.repeat(254)}AB${'c'.repeat(44)}`; // 300 characters
    const capped = evaluateGate(cleanInput({ releaseTag: long, policy: { maxUnfinishedIssues: 0 }, issues: [inV1('A-1', { fixVersions: [long] }), inV1('A-2', { fixVersions: [`${'r'.repeat(253)}XAB`] })] }));
    assert.deepEqual(scopeRule(capped).evidence.map((e) => e.id), ['A-1']);
    assert.equal(scopeRule(capped).message, `1 unfinished issue(s) in release "${'r'.repeat(254)}A"; policy allows 0.`);

    const dirty = evaluateGate(cleanInput({ releaseTag: 'v1\u0000\n (rc)\u202e', policy: { maxUnfinishedIssues: 0 }, issues: [inV1('A-1', { fixVersions: ['v1 (rc)'] }), inV1('A-2', { fixVersions: ['v1\u0000\n (rc)\u202e'] })] }));
    assert.equal(scopeRule(dirty).message, '2 unfinished issue(s) in release "v1 (rc)"; policy allows 0.');
  });
  test('a fix version with no usable name is unreadable, never "no release": it fails closed like any source', () => {
    for (const input of [{ releaseTag: '\u0000\u0001' }, { releaseTag: '   ' }, { releaseTag: null, sources: { release: { ok: false, error: 'the fix version name has no usable characters' } } }]) {
      const closed = evaluateGate(cleanInput({ ...input, policy: { maxUnfinishedIssues: 0 }, issues: [] }));
      assert.deepEqual([scopeRule(closed).status, scopeRule(closed).code], ['BLOCK', 'SOURCE_UNAVAILABLE'], JSON.stringify(input));
      assert.equal(scopeRule(closed).message, 'Could not verify: release lookup failed (the fix version name has no usable characters).');
      assert.equal(closed.verdict, 'BLOCK');
      assert.equal(closed.canOverride, false);
      assert.deepEqual(coverageFor(closed.rules), []);
      const open = evaluateGate(cleanInput({ ...input, policy: { maxUnfinishedIssues: 0, failClosed: false }, issues: [] }));
      assert.deepEqual([scopeRule(open).status, scopeRule(open).code], ['WARN', 'SOURCE_UNAVAILABLE'], JSON.stringify(input));
      // With no limit set the rule is off, so there is nothing to verify.
      assert.equal(scopeRule(evaluateGate(cleanInput({ ...input, issues: [] }))).code, 'RELEASE_SCOPE_NOT_CHECKED');
    }
    // An invalid limit is still reported first.
    assert.equal(scopeRule(evaluateGate(cleanInput({ releaseTag: '\u0000', policy: { maxUnfinishedIssues: 'x' } }))).code, 'POLICY_INVALID');
  });
  test('a blocker in the release counts for both rules', () => {
    const r = run(0, [inV1('A-1', { priority: 'Highest' })]);
    assert.deepEqual(r.failedRules.map((f) => f.rule), ['NO_OPEN_BLOCKERS', 'RELEASE_SCOPE_COMPLETE']);
    assert.equal(r.score, 20);
    assert.deepEqual(r.evidenceLinks.map((l) => l.url), ['https://x/browse/A-1', 'https://x/wiki/1']); // the issue is linked once
  });
  test('if Jira could not be read, the count is not trusted: could not verify', () => {
    const closed = run(5, [], { sources: { jira: { ok: false, error: '503' } } });
    assert.deepEqual([scopeRule(closed).status, scopeRule(closed).code], ['BLOCK', 'SOURCE_UNAVAILABLE']);
    assert.equal(closed.canOverride, false);
    const open = evaluateGate(cleanInput({ releaseTag: 'v1', policy: { maxUnfinishedIssues: 5, failClosed: false }, sources: { jira: { ok: false } } }));
    assert.deepEqual([scopeRule(open).status, scopeRule(open).code], ['WARN', 'SOURCE_UNAVAILABLE']);
    // With the rule off there is nothing to verify, so nothing new is reported.
    assert.equal(scopeRule(evaluateGate(cleanInput({ releaseTag: 'v1', sources: { jira: { ok: false } } }))).code, 'RELEASE_SCOPE_NOT_CHECKED');
  });
  test('an override covers the issues open when it was approved; one more unfinished issue blocks again', () => {
    const covers = [{ rule: 'RELEASE_SCOPE_COMPLETE', code: 'UNFINISHED_WORK', ids: ['A-1', 'A-2'] }];
    assert.deepEqual(coverageFor(run(0, [inV1('A-2'), inV1('A-1')]).rules), covers);
    assert.equal(run(0, [inV1('A-1'), inV1('A-2')], { overrides: [cover(covers)] }).verdictLabel, 'PASS (OVERRIDDEN)');
    assert.equal(run(0, [inV1('A-1')], { overrides: [cover(covers)] }).verdictLabel, 'PASS (OVERRIDDEN)');
    assert.equal(run(0, [inV1('A-1'), inV1('A-2'), inV1('A-3')], { overrides: [cover(covers)] }).verdict, 'BLOCK');
  });
  test('called directly, the rule reads the same way', () => {
    const { policy } = normalizePolicy({ maxUnfinishedIssues: 0 });
    assert.equal(evaluateReleaseScope([inV1('A-1')], policy, 'v1').code, 'UNFINISHED_WORK');
    assert.equal(evaluateReleaseScope([inV1('A-1')], policy, null).code, 'RELEASE_SCOPE_NOT_CHECKED');
    // The gated issue is left out by exact key only; no key means every open issue counts.
    assert.equal(evaluateReleaseScope([inV1('A-1')], policy, 'v1', {}, false, 'A-1').code, 'OK');
    assert.equal(evaluateReleaseScope([inV1('A-1'), inV1('A-2')], policy, 'v1', {}, false, 'A-1').code, 'UNFINISHED_WORK');
    assert.deepEqual(evaluateReleaseScope([inV1('A-1'), inV1('A-2')], policy, 'v1', {}, false, 'A-1').evidence.map((e) => e.id), ['A-2']);
    assert.equal(evaluateReleaseScope([inV1('A-1')], policy, 'v1', {}, false, 'a-1').code, 'UNFINISHED_WORK');
    assert.equal(evaluateReleaseScope([inV1('A-1')], policy, 'v1', {}, false, null).code, 'UNFINISHED_WORK');
    for (const odd of ['', 0, true, {}, ['A-1']]) {
      assert.equal(scopeRule(evaluateGate(cleanInput({ releaseTag: 'v1', gatedIssueKey: odd, policy: { maxUnfinishedIssues: 0 }, issues: [inV1('A-1')] }))).code, 'UNFINISHED_WORK', JSON.stringify(odd));
    }
    assert.equal(scopeRule(evaluateGate(cleanInput({ releaseTag: 'v1', gatedIssueKey: 'A-1', policy: { maxUnfinishedIssues: 0 }, issues: [inV1('A-1')] }))).code, 'OK');
    assert.equal(evaluateReleaseScope([inV1('A-1')], policy, 'v1', {}, true).code, 'POLICY_INVALID');
    // Raw data that is not a count never reads as "within the limit".
    for (const limit of [undefined, '0', -1, 1.5, NaN]) assert.equal(evaluateReleaseScope([inV1('A-1')], { maxUnfinishedIssues: limit }, 'v1').code, 'POLICY_INVALID', String(limit));
  });
});

describe('an invalid stored value for a new key blocks: POLICY_INVALID', () => {
  const BAD_WINDOWS = [[{ id: 'a', name: 'A', from: 'soon', to: 'later' }], 'none', null, 5, [{ id: 'a' }], [win('a', '2026-12-21T00:00:00Z', '2026-12-20T00:00:00Z')]];
  const BAD_LIMITS = ['5', -1, 1001, 1.5, false, [], {}];
  const ANY_COVER = [
    { rule: 'CHANGE_FREEZE', code: 'POLICY_INVALID', ids: [] },
    { rule: 'RELEASE_SCOPE_COMPLETE', code: 'POLICY_INVALID', ids: [] },
    { rule: 'CHANGE_FREEZE', code: 'FREEZE_ACTIVE', ids: ['a'] },
  ];

  test('invalid freezeWindows: BLOCK, POLICY_INVALID, not coverable', () => {
    for (const freezeWindows of BAD_WINDOWS) {
      const r = evaluateGate(cleanInput({ policy: { freezeWindows }, overrides: [cover(ANY_COVER)] }));
      const label = JSON.stringify(freezeWindows);
      assert.equal(r.verdict, 'BLOCK', label);
      assert.equal(r.verdictLabel, 'BLOCK', label);
      assert.equal(r.score, 60, label);
      assert.deepEqual([freezeRule(r).status, freezeRule(r).code, freezeRule(r).evidence], ['BLOCK', 'POLICY_INVALID', []], label);
      assert.equal(r.override, null, label);
      assert.equal(r.canOverride, false, label);
      assert.deepEqual(coverageFor(r.rules), [], label);
      assert.match(overrideRule(r).message, /stored policy value is not valid\. Overrides never cover that/, label);
      assert.deepEqual(r.failedRules.map((f) => f.rule), ['CHANGE_FREEZE'], label);
    }
  });
  test('invalid maxUnfinishedIssues: BLOCK, POLICY_INVALID, not coverable, with or without a release in scope', () => {
    for (const maxUnfinishedIssues of BAD_LIMITS) {
      for (const releaseTag of ['v1', null]) {
        const r = evaluateGate(cleanInput({ releaseTag, policy: { maxUnfinishedIssues }, overrides: [cover(ANY_COVER)] }));
        const label = `${JSON.stringify(maxUnfinishedIssues)} ${releaseTag}`;
        assert.equal(r.verdict, 'BLOCK', label);
        assert.deepEqual([scopeRule(r).status, scopeRule(r).code], ['BLOCK', 'POLICY_INVALID'], label);
        assert.equal(r.override, null, label);
        assert.equal(r.canOverride, false, label);
        assert.deepEqual(coverageFor(r.rules), [], label);
      }
    }
  });
  test('it blocks even when policy says an unreadable source only warns, and when overrides are off', () => {
    const r = evaluateGate(cleanInput({ policy: { freezeWindows: 'none', maxUnfinishedIssues: 'x', failClosed: false, allowOverrides: false } }));
    assert.equal(r.verdict, 'BLOCK');
    assert.equal(r.score, 20);
    assert.deepEqual(r.failedRules.map((f) => f.rule), ['CHANGE_FREEZE', 'RELEASE_SCOPE_COMPLETE']);
    assert.match(r.failedRules[0].message, /freezeWindows is not valid/);
    assert.match(r.failedRules[1].message, /maxUnfinishedIssues is not valid/);
  });
  test('an override cannot be built for it, and one for a real failure does not excuse it', () => {
    const r = evaluateGate(cleanInput({ policy: { maxUnfinishedIssues: 'x' } }));
    assert.throws(() => buildOverride({ target: 'SHIP-1', approver: 'Ana', reason: 'CAB approved hotfix', expiresHours: 1, now: NOW, id: 'x', covers: coverageFor(r.rules) }), /nothing to override/);
    const A1 = { key: 'A-1', priority: 'Highest', statusCategory: 'new' };
    const withBlocker = evaluateGate(cleanInput({ issues: [A1], policy: { maxUnfinishedIssues: 'x' }, overrides: [cover([{ rule: 'NO_OPEN_BLOCKERS', code: 'OPEN_BLOCKERS', ids: ['A-1'] }])] }));
    assert.equal(withBlocker.verdict, 'BLOCK');
    assert.equal(withBlocker.canOverride, false);
    assert.deepEqual(coverageFor(withBlocker.rules), [{ rule: 'NO_OPEN_BLOCKERS', code: 'OPEN_BLOCKERS', ids: ['A-1'] }]);
  });
  test('the "defaults used" warning names only keys that do fall back to a default', () => {
    const r = evaluateGate(cleanInput({ policy: { freezeWindows: 'none', maxStaleDocDays: 0 } }));
    assert.deepEqual(r.warnings, [{ rule: 'POLICY_CONFIG', message: 'Invalid policy values ignored (defaults used): maxStaleDocDays.' }]);
    assert.deepEqual(evaluateGate(cleanInput({ policy: { freezeWindows: 'none' } })).warnings, []);
  });
  test('normalizePolicy reports the blocking keys separately', () => {
    const { invalid, blocking, policy } = normalizePolicy({ freezeWindows: 'none', maxUnfinishedIssues: -1, maxOpenBlockers: -1 });
    assert.deepEqual(invalid.sort(), ['freezeWindows', 'maxOpenBlockers', 'maxUnfinishedIssues']);
    assert.deepEqual(blocking, ['freezeWindows', 'maxUnfinishedIssues']);
    assert.deepEqual(policy.freezeWindows, []);
    assert.equal(policy.maxUnfinishedIssues, null);
  });
});

describe('canOverride is decided once, by the engine', () => {
  const A1 = { key: 'A-1', priority: 'Highest', statusCategory: 'new' };
  const COVER = [{ rule: 'NO_OPEN_BLOCKERS', code: 'OPEN_BLOCKERS', ids: ['A-1'] }];

  test('the never-coverable reasons are an unreadable source and an invalid policy value', () => {
    assert.deepEqual([...NEVER_COVERABLE], ['SOURCE_UNAVAILABLE', 'POLICY_INVALID']);
    assert.ok(Object.isFrozen(NEVER_COVERABLE));
  });
  test('true only for a blocked gate whose every blocking reason is coverable', () => {
    const cases = [
      ['clean', cleanInput(), false],
      ['warn only', cleanInput({ docs: [{ id: 'd', title: 'rb', lastUpdated: daysAgo(45) }] }), false],
      ['blocker', cleanInput({ issues: [A1] }), true],
      ['no runbook', cleanInput({ docs: [] }), true],
      ['freeze', cleanInput({ policy: { freezeWindows: [HOLIDAY] } }), true],
      ['blocker, overrides off', cleanInput({ issues: [A1], policy: { allowOverrides: false } }), false],
      ['blocker, already overridden', cleanInput({ issues: [A1], overrides: [cover(COVER)] }), false],
      ['unreadable source', cleanInput({ sources: { confluence: { ok: false } } }), false],
      ['blocker and an unreadable source', cleanInput({ issues: [A1], sources: { confluence: { ok: false } } }), false],
      ['unreadable source that only warns', cleanInput({ sources: { confluence: { ok: false } }, policy: { failClosed: false } }), false],
      ['blocker, and an unreadable source that only warns', cleanInput({ issues: [A1], sources: { confluence: { ok: false } }, policy: { failClosed: false } }), true],
      ['invalid policy value', cleanInput({ policy: { freezeWindows: 'none' } }), false],
      ['blocker and an invalid policy value', cleanInput({ issues: [A1], policy: { maxUnfinishedIssues: 'x' } }), false],
    ];
    for (const [name, input, expected] of cases) assert.equal(evaluateGate(input).canOverride, expected, name);
  });
  test('overrideRefusal gives the reason in plain words whenever canOverride is false, and nothing when it is true', () => {
    const why = (input) => overrideRefusal(evaluateGate(input));
    assert.equal(why(cleanInput({ issues: [A1] })), null);
    assert.equal(why(cleanInput({ policy: { freezeWindows: [HOLIDAY] } })), null);
    assert.match(why(cleanInput()), /^nothing to override: the gate is not blocked$/);
    assert.match(why(cleanInput({ docs: [{ id: 'd', title: 'rb', lastUpdated: daysAgo(45) }] })), /not blocked/);
    assert.match(why(cleanInput({ issues: [A1], policy: { allowOverrides: false } })), /^overrides are disabled by policy$/);
    assert.match(why(cleanInput({ issues: [A1], overrides: [cover(COVER)] })), /already covers/);
    assert.match(why(cleanInput({ issues: [A1], policy: { maxUnfinishedIssues: 'x' } })), /^a stored policy value is not valid/);
    assert.match(why(cleanInput({ issues: [A1], policy: { freezeWindows: 'none' } })), /^a stored policy value is not valid/);
    assert.match(why(cleanInput({ issues: [A1], sources: { confluence: { ok: false } } })), /^a source could not be read/);
    const both = why(cleanInput({ issues: [A1], policy: { freezeWindows: 'none' }, sources: { jira: { ok: false } } }));
    assert.match(both, /a stored policy value is not valid.*; a source could not be read/);
    // An unreadable source that only warns does not stop an override of a real blocker.
    assert.equal(why(cleanInput({ issues: [A1], sources: { confluence: { ok: false } }, policy: { failClosed: false } })), null);
    // It follows canOverride and nothing else: every situation, and anything that is not a result.
    for (const { name, input } of V1_SITUATIONS) {
      const r = evaluateGate(input);
      assert.equal(overrideRefusal(r) === null, r.canOverride === true, name);
    }
    for (const odd of [null, undefined, {}, { canOverride: 'true' }, { canOverride: 1, rules: [] }]) assert.equal(typeof overrideRefusal(odd), 'string', JSON.stringify(odd));
  });
  test('canOverride agrees with coverageFor: true exactly when a full override could be built', () => {
    for (const { name, input } of V1_SITUATIONS) {
      const r = evaluateGate(input);
      const blocking = r.rules.filter((x) => x.status === 'BLOCK');
      const buildable = r.rawVerdict === 'BLOCK' && !r.override && r.policy.allowOverrides && coverageFor(r.rules).length === blocking.length;
      assert.equal(r.canOverride, buildable, name);
    }
  });
});

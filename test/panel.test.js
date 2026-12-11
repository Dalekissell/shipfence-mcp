// What the gate screens show for a result. These helpers are pure, so the labels, the
// ordering, the counts and the countdown are tested here without rendering anything.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { evaluateGate, RULES } from '../src/policy/engine.js';
import { diffRuns, describeRun } from '../src/policy/receipt.js';
import {
  blockingRules,
  cardRules,
  changeLines,
  countdown,
  countsLine,
  defaultHours,
  displayText,
  evidenceLabel,
  durationLabel,
  hourOptions,
  notRecorded,
  overrideAction,
  overrideFormErrors,
  policyNotes,
  relativeTime,
  ruleKind,
  ruleLozenge,
  ruleName,
  scopeNotes,
  scopeText,
  shortHash,
  topReason,
  unverifiedText,
  utcLabel,
  utcTime,
  verdictView,
  viaLabel,
  POLICY_LABELS,
  RULE_NAMES,
} from '../src/policy/panel.js';

const NOW = '2026-12-10T12:00:00.000Z';
const at = (minutes) => new Date(Date.parse(NOW) + minutes * 60000).toISOString();
const BLOCKER = { key: 'SHIP-7', summary: 'SQL injection', priority: 'Highest', labels: [], fixVersions: ['v1'], statusCategory: 'new' };
const DOC = { id: '1', title: 'Rollback runbook', lastUpdated: at(-60 * 48) };
const OVERRIDE = { id: 'o-1', target: 'SHIP-1', approver: 'Ana Lead', reason: 'CAB approved hotfix', createdAt: at(-60), expiresAt: at(180), covers: [{ rule: 'NO_OPEN_BLOCKERS', code: 'OPEN_BLOCKERS', ids: ['SHIP-7'] }] };
const input = (over = {}) => ({ target: 'SHIP-1', serviceName: 'payments', now: NOW, issues: [], incidents: [], docs: [DOC], overrides: [], sources: {}, ...over });
const gate = (over = {}, extra = {}) => ({ ...evaluateGate(input(over)), viewer: { canOverride: true }, receipt: 'a'.repeat(64), ...extra });
const down = (...names) => Object.fromEntries(names.map((n) => [n, { ok: false, error: `${n} returned HTTP 503` }]));

describe('vocabulary', () => {
  test('the four verdict titles are the ones the panel has always shown', () => {
    assert.deepEqual(verdictView({ verdict: 'BLOCK' }), { key: 'blocked', title: 'BLOCKED', lozenge: 'Blocked' });
    assert.deepEqual(verdictView({ verdict: 'WARN' }), { key: 'warn', title: 'WARN', lozenge: 'Warn' });
    assert.deepEqual(verdictView({ verdict: 'PASS' }), { key: 'clear', title: 'CLEAR TO SHIP', lozenge: 'Clear' });
    assert.deepEqual(verdictView({ verdict: 'PASS', overridden: true }), { key: 'overridden', title: 'CLEAR TO SHIP (OVERRIDDEN)', lozenge: 'Overridden' });
  });
  test('anything that is not a known verdict is drawn as blocked, never as clear', () => {
    for (const verdict of [undefined, null, '', 'pass', 'OK', 'PASS (OVERRIDDEN)', 1]) assert.equal(verdictView({ verdict }).key, 'blocked', String(verdict));
    assert.equal(verdictView().key, 'blocked');
    assert.equal(verdictView({ verdict: 'BLOCK', overridden: true }).key, 'blocked');
  });
  test('every engine rule has a display name; an unknown rule shows its id', () => {
    assert.deepEqual(Object.keys(RULE_NAMES).sort(), Object.values(RULES).sort());
    assert.equal(ruleName('CHANGE_FREEZE'), 'No change freeze');
    assert.equal(ruleName('RELEASE_SCOPE_COMPLETE'), 'Release scope complete');
    assert.equal(ruleName('CUSTOM_CHECK:x'), 'CUSTOM_CHECK:x');
    assert.equal(ruleName('constructor'), 'constructor');
  });
});

describe('rule cards', () => {
  test('kinds: could not verify, blocked, warn, not checked, pass', () => {
    const g = gate({ issues: [BLOCKER], docs: [{ ...DOC, lastUpdated: at(-60 * 24 * 45) }], sources: down('incidents') });
    const kinds = Object.fromEntries(g.rules.map((r) => [r.rule, ruleKind(r)]));
    assert.deepEqual(kinds, { NO_OPEN_BLOCKERS: 'blocked', NO_ACTIVE_INCIDENTS: 'unverified', RUNBOOK_FRESHNESS: 'warn', CHANGE_FREEZE: 'pass', RELEASE_SCOPE_COMPLETE: 'off', OVERRIDE_CHECK: 'pass' });
    assert.deepEqual(g.rules.map(ruleLozenge), ['Blocked', 'Could not verify', 'Warn', 'Pass', 'Not checked', 'Pass']);
    assert.equal(ruleKind(gate({ policy: { checkIncidents: false } }).rules[1]), 'off');
    assert.equal(ruleKind(gate({ policy: { freezeWindows: 'x' } }).rules[3]), 'blocked');
  });
  test('a status the screen does not know is never drawn as a pass', () => {
    for (const status of [undefined, 'ERROR', 'pass', null]) assert.equal(ruleKind({ status, code: 'OK' }), 'blocked');
    assert.equal(ruleKind(undefined), 'blocked');
  });
  test('a source that could not be read and only warns is still "could not verify"', () => {
    const g = gate({ sources: down('confluence'), policy: { failClosed: false } });
    const runbook = g.rules.find((r) => r.rule === 'RUNBOOK_FRESHNESS');
    assert.equal(runbook.status, 'WARN');
    assert.equal(ruleKind(runbook), 'unverified');
    assert.deepEqual(unverifiedText(runbook), { body: 'ShipFence could not read Confluence. Policy treats this as a warning, not a block.', error: 'Error: confluence returned HTTP 503' });
    assert.equal(topReason(g, NOW), 'Could not verify Confluence. Policy treats this as a warning.');
  });
  test('could-not-verify text names the source in plain words and keeps the error apart', () => {
    const g = gate({ sources: down('jira', 'incidents') });
    assert.equal(unverifiedText(g.rules[0]).body, 'ShipFence could not read Jira issues, so it cannot say this check passes. No override can cover this. Ask a Jira admin to run the setup check on the ShipFence policy page. It shows whether ShipFence can read Jira issues.');
    // The advice points at the setup check, which has a row for each source (test/health.test.js).
    for (const rule of g.rules.slice(0, 2)) assert.match(unverifiedText(rule).body, /run the setup check on the ShipFence policy page\. It shows whether ShipFence can read (Jira issues|incidents)\.$/);
    assert.match(unverifiedText(g.rules[1]).body, /could not read incidents,/);
    assert.equal(unverifiedText(g.rules[0]).error, 'Error: jira returned HTTP 503');
    assert.equal(unverifiedText({ status: 'BLOCK', code: 'SOURCE_UNAVAILABLE' }).error, null);
    assert.match(unverifiedText({ status: 'BLOCK', code: 'SOURCE_UNAVAILABLE', source: 'toString' }).body, /could not read a source,/);
    // A fix version name that could not be read is fixed on the version, not on the policy page.
    const release = gate({ releaseTag: null, policy: { maxUnfinishedIssues: 0 }, sources: { release: { ok: false, error: 'the fix version name has no usable characters' } } });
    const rule = release.rules.find((r) => r.rule === 'RELEASE_SCOPE_COMPLETE');
    assert.equal(ruleKind(rule), 'unverified');
    assert.deepEqual(unverifiedText(rule), {
      body: "ShipFence could not read the issue's fix version name, so it cannot say this check passes. No override can cover this. Give the fix version a name with letters or numbers.",
      error: 'Error: the fix version name has no usable characters',
    });
    assert.equal(topReason(release, NOW), "Could not verify the issue's fix version name. The release is blocked until ShipFence can read it.");
    assert.deepEqual(overrideAction(release), { show: false, note: 'A source could not be read. Overrides never cover that.' });
  });
  test('worst first: could not verify, blocked, could not verify as a warning, warn, then the rest in engine order', () => {
    const g = gate({ issues: [BLOCKER], docs: [{ ...DOC, lastUpdated: at(-60 * 24 * 45) }], sources: down('incidents') });
    assert.deepEqual(cardRules(g).map((r) => r.rule), ['NO_ACTIVE_INCIDENTS', 'NO_OPEN_BLOCKERS', 'RUNBOOK_FRESHNESS', 'CHANGE_FREEZE', 'RELEASE_SCOPE_COMPLETE']);
    const open = gate({ sources: down('jira'), incidents: [{ key: 'OPS-1', priority: 'High', services: ['payments'], statusCategory: 'new' }], policy: { failClosed: false } });
    assert.deepEqual(cardRules(open).map((r) => [r.rule, r.status]).slice(0, 2), [['NO_OPEN_BLOCKERS', 'WARN'], ['NO_ACTIVE_INCIDENTS', 'WARN']]);
    const two = gate({ issues: [BLOCKER], docs: [] });
    assert.deepEqual(cardRules(two).map((r) => r.rule).slice(0, 2), ['NO_OPEN_BLOCKERS', 'RUNBOOK_FRESHNESS']);
  });
  test('the override check is never a card, and a clean gate still shows every check', () => {
    const cards = cardRules(gate());
    assert.equal(cards.length, 5);
    assert.ok(!cards.some((r) => r.rule === 'OVERRIDE_CHECK'));
    assert.deepEqual(cardRules(undefined), []);
  });
});

describe('the slab', () => {
  test('counts', () => {
    assert.equal(countsLine(gate()), 'No failures, no warnings');
    assert.equal(countsLine(gate({ docs: [{ ...DOC, lastUpdated: at(-60 * 24 * 45) }] })), 'No failures, 1 warning');
    assert.equal(countsLine(gate({ issues: [BLOCKER] })), '1 failing, no warnings');
    assert.equal(countsLine(gate({ issues: [BLOCKER], docs: [], incidents: [{ key: 'OPS-1', priority: 'High', services: ['payments'], statusCategory: 'new' }] })), '2 failing, 1 warning');
    assert.equal(countsLine(gate({ issues: [BLOCKER], overrides: [OVERRIDE] })), '1 failing, covered by an override');
  });
  test('scope, policy and history notes are notices: they are not counted as warnings', () => {
    const g = gate({ policy: { maxOpenBlockers: -1 } });
    g.warnings.push({ rule: 'SCOPE', message: 'scope note' }, { rule: 'HISTORY', message: 'This run was not recorded.' });
    assert.equal(g.warnings.length, 3);
    assert.equal(countsLine(g), 'No failures, no warnings');
    assert.deepEqual(scopeNotes(g), ['scope note']);
    assert.deepEqual(policyNotes(g), ['Invalid policy values ignored (defaults used): "Open blockers allowed".']);
  });
  test('the top reason is the worst rule, in the engine\'s words', () => {
    assert.equal(topReason(gate({ issues: [BLOCKER] }), NOW), '1 open blocker issue; policy allows 0.');
    assert.equal(topReason(gate({ issues: [BLOCKER, { ...BLOCKER, key: 'SHIP-8' }] }), NOW), '2 open blocker issues; policy allows 0.');
    assert.equal(topReason(gate({ docs: [{ ...DOC, lastUpdated: at(-60 * 24 * 45) }] }), NOW), 'Freshest runbook is stale: 45 days old, limit 30 days.');
  });
  test('a check that did not run did not pass: the top reason says how many were left out', () => {
    // With the default policy the release rule is not checked, so "All checks passed." would be untrue.
    assert.equal(topReason(gate(), NOW), 'All checks that ran passed. 1 not checked.');
    assert.equal(topReason(gate({ policy: { checkIncidents: false } }), NOW), 'All checks that ran passed. 2 not checked.');
    // Every rule ran: a release in scope and a limit set.
    const all = gate({ releaseTag: 'v1', policy: { maxUnfinishedIssues: 5 } });
    assert.ok(cardRules(all).every((r) => ruleKind(r) === 'pass'));
    assert.equal(topReason(all, NOW), 'All checks passed.');
    // The number is the count of "Not checked" cards on the screen.
    for (const g of [gate(), gate({ policy: { checkIncidents: false } }), all]) {
      const off = cardRules(g).filter((r) => ruleLozenge(r) === 'Not checked').length;
      assert.equal(topReason(g, NOW).includes(`${off} not checked`), off > 0);
    }
  });
  test('engine messages are shown with real plurals and the policy page\'s own labels; the engine strings are not changed', () => {
    const cases = {
      '1 open blocker issue(s); policy allows 0.': '1 open blocker issue; policy allows 0.',
      '3 open blocker issue(s), within the allowance of 5.': '3 open blocker issues, within the allowance of 5.',
      '1 active P1 incident(s) for service "payments".': '1 active P1 incident for service "payments".',
      '2 active P2 incident(s).': '2 active P2 incidents.',
      'Runbook found, 1 day(s) old.': 'Runbook found, 1 day old.',
      'Freshest runbook is stale: 45 day(s) old, limit 30 days.': 'Freshest runbook is stale: 45 days old, limit 30 days.',
      '0 unfinished issue(s) in release "v1", not counting SHIP-1, within the limit of 0.': '0 unfinished issues in release "v1", not counting SHIP-1, within the limit of 0.',
      'The stored policy value for maxUnfinishedIssues is not valid, so this rule blocks. A Jira admin must correct it on the ShipFence policy page.':
        'The stored policy value for "Unfinished issues allowed in a release" is not valid, so this rule blocks. A Jira admin must correct it on the ShipFence policy page.',
      'Invalid policy values ignored (defaults used): maxStaleDocDays, failClosed.': 'Invalid policy values ignored (defaults used): "Runbook is stale after (days)", "Block when a source cannot be read".',
      'No change freeze is active.': 'No change freeze is active.',
    };
    for (const [engine, shown] of Object.entries(cases)) assert.equal(displayText(engine), shown);
    // A name the engine quoted is left alone, even when it looks like a setting or a count.
    assert.equal(displayText('2 unfinished issue(s) in release "failClosed 3 thing(s)"; policy allows 0.'), '2 unfinished issues in release "failClosed 3 thing(s)"; policy allows 0.');
    assert.equal(displayText(undefined), '');
    // The real engine messages go through it, and the result keeps its own text.
    const g = gate({ issues: [BLOCKER], policy: { maxUnfinishedIssues: 'x', maxOpenBlockers: -1 } });
    assert.equal(g.rules[0].message, '1 open blocker issue(s); policy allows 0.');
    assert.match(displayText(g.rules.find((r) => r.rule === 'RELEASE_SCOPE_COMPLETE').message), /for "Unfinished issues allowed in a release" is not valid/);
    assert.deepEqual(policyNotes(g), ['Invalid policy values ignored (defaults used): "Open blockers allowed".']);
  });
  test('the labels are the policy page\'s labels, one for every setting', async () => {
    const { DEFAULT_POLICY } = await import('../src/policy/defaults.js');
    assert.deepEqual(Object.keys(POLICY_LABELS).sort(), Object.keys(DEFAULT_POLICY).sort());
    const page = readFileSync(new URL('../src/frontend/admin.jsx', import.meta.url), 'utf8');
    const onPage = Object.fromEntries([...page.matchAll(/\bkey: '([A-Za-z0-9]+)',\s+type: '[a-z]+',\s+label: '([^']+)'/g)].map((m) => [m[1], m[2]]));
    onPage.freezeWindows = /const FIELD_LABELS = \{ freezeWindows: '([^']+)' \};/.exec(page)[1];
    assert.deepEqual({ ...POLICY_LABELS }, onPage);
  });
  test('an evidence label keeps issue text exactly; only the age the engine adds to a page is reworded', () => {
    assert.equal(evidenceLabel({ kind: 'page', id: '1', label: 'Runbook page (1 day(s) old)' }), 'Runbook page (1 day old)');
    assert.equal(evidenceLabel({ kind: 'page', id: '1', label: 'Payments runbook (45 day(s) old)' }), 'Payments runbook (45 days old)');
    assert.equal(evidenceLabel({ kind: 'page', id: '1', label: 'Runbook page (last-updated date unknown)' }), 'Runbook page (last-updated date unknown)');
    assert.equal(evidenceLabel({ kind: 'issue', id: 'SHIP-7', label: 'SHIP-7: fix 2 thing(s) for failClosed (3 day(s) old)' }), 'SHIP-7: fix 2 thing(s) for failClosed (3 day(s) old)');
    assert.equal(evidenceLabel({ kind: 'window', id: 'w', label: 'Holiday freeze (until 2026-12-12 00:00 UTC)' }), 'Holiday freeze (until 2026-12-12 00:00 UTC)');
    assert.equal(evidenceLabel({ kind: 'issue', id: 'SHIP-7' }), 'SHIP-7');
  });
  test('an unreadable source outranks a failure, and is worded for a person', () => {
    assert.equal(topReason(gate({ issues: [BLOCKER], sources: down('confluence') }), NOW), 'Could not verify Confluence. The release is blocked until ShipFence can read it.');
    assert.equal(topReason(gate({ sources: down('jira'), policy: { failClosed: false } }), NOW), 'Could not verify Jira issues. Policy treats this as a warning.');
  });
  test('an overridden gate names the approver and the time left', () => {
    const g = gate({ issues: [BLOCKER], overrides: [OVERRIDE] });
    assert.equal(topReason(g, NOW), 'Override by Ana Lead. Ends in 3 h.');
    assert.equal(topReason(g, at(181)), 'Override by Ana Lead. It has ended.');
  });
});

describe('scope line', () => {
  test('says what was checked, and offers the hint only for an issue checked wide', () => {
    assert.deepEqual(scopeText({ projectKey: 'SHIP', issueKey: 'SHIP-12', releaseTag: 'v2.4.0', serviceName: 'payments' }), { line: 'Checked: SHIP-12, release v2.4.0, service payments', wide: false });
    assert.deepEqual(scopeText({ projectKey: 'SHIP', issueKey: 'SHIP-12', releaseTag: null, serviceName: null }), { line: 'Checked: SHIP-12, all open issues in the project, any service', wide: true });
    assert.equal(scopeText({ projectKey: 'SHIP', issueKey: 'SHIP-12', releaseTag: 'v1', serviceName: null }).wide, true);
    assert.deepEqual(scopeText({ projectKey: 'SHIP', issueKey: null, releaseTag: null, serviceName: null }), { line: 'Checked: SHIP, all open issues in the project, any service', wide: false });
    assert.equal(scopeText(undefined), null);
  });
});

describe('times', () => {
  test('UTC labels and relative times', () => {
    assert.equal(utcLabel('2026-12-10T18:00:30.000Z'), '2026-12-10 18:00 UTC');
    assert.equal(utcLabel('garbage'), '');
    assert.equal(utcTime('2026-12-10T18:00:30.000Z'), '18:00 UTC');
    assert.equal(utcTime('garbage'), '');
    assert.equal(relativeTime(at(0), NOW), 'just now');
    assert.equal(relativeTime(at(-0.9), NOW), 'just now');
    assert.equal(relativeTime(at(-3), NOW), '3 min ago');
    assert.equal(relativeTime(at(-59), NOW), '59 min ago');
    assert.equal(relativeTime(at(-60), NOW), '1 h ago');
    assert.equal(relativeTime(at(-60 * 24 * 4 - 5), NOW), '4 d ago');
    assert.equal(relativeTime(at(5), NOW), 'just now'); // a clock a little ahead
    assert.equal(relativeTime(null, NOW), '');
  });
  test('durations to the minute', () => {
    const m = 60000;
    assert.equal(durationLabel(134 * m), '2 h 14 min');
    assert.equal(durationLabel(120 * m), '2 h');
    assert.equal(durationLabel(14 * m + 59000), '14 min');
    assert.equal(durationLabel(59000), 'under a minute');
    assert.equal(durationLabel(50 * 60 * m), '2 d 2 h');
    assert.equal(durationLabel(48 * 60 * m), '2 d');
    assert.equal(durationLabel(NaN), 'under a minute');
  });
});

describe('override countdown', () => {
  const o = { createdAt: at(-60), expiresAt: at(180) };
  test('minute-level label and the share of time left', () => {
    assert.deepEqual(countdown(o, NOW), { ended: false, remaining: '3 h', label: 'Override ends in 3 h', fraction: 0.75 });
    assert.equal(countdown(o, at(46)).label, 'Override ends in 2 h 14 min');
    assert.equal(countdown(o, at(166)).label, 'Override ends in 14 min');
    assert.equal(countdown(o, at(179.5)).label, 'Override ends in under a minute');
    assert.equal(countdown(o, at(120)).fraction, 0.25);
  });
  test('at and after the end instant it has ended, matching the engine (the end instant is not inside)', () => {
    assert.deepEqual(countdown(o, at(180)), { ended: true, remaining: '', label: 'Override has ended. Re-run gate to see the current verdict.', fraction: 0 });
    assert.equal(countdown(o, at(500)).ended, true);
  });
  test('with no start time there is no bar; with no end time there is no countdown', () => {
    assert.equal(countdown({ expiresAt: at(180) }, NOW).fraction, null);
    assert.equal(countdown({ expiresAt: at(180) }, NOW).label, 'Override ends in 3 h');
    assert.deepEqual(countdown({}, NOW), { ended: false, remaining: '', label: 'Override on file.', fraction: null });
  });
  test('display only: the helper never changes the result, and the engine never reads a clock', () => {
    const g = gate({ issues: [BLOCKER], overrides: [OVERRIDE] });
    const before = JSON.stringify(g);
    countdown(g.override, at(999));
    topReason(g, at(999));
    assert.equal(JSON.stringify(g), before);
    assert.equal(g.verdictLabel, 'PASS (OVERRIDDEN)'); // still what the engine said at its own `now`
    for (const file of ['engine.js', 'panel.js', 'receipt.js']) {
      // Comments are taken out first: the engine's header says in words that it reads no clock.
      const code = readFileSync(new URL(`../src/policy/${file}`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
      assert.ok(!/Date\.now\(|new Date\(\)|setInterval|setTimeout/.test(code), `${file} reads no clock`);
    }
  });
});

describe('override form', () => {
  test('choices never exceed the policy maximum, and the maximum is always offered', () => {
    assert.deepEqual(hourOptions(72).map((o) => o.value), [1, 2, 4, 8, 24, 48, 72]);
    assert.deepEqual(hourOptions(24).map((o) => o.value), [1, 2, 4, 8, 24]);
    assert.deepEqual(hourOptions(6).map((o) => o.value), [1, 2, 4, 6]);
    assert.deepEqual(hourOptions(1), [{ label: '1 hour', value: 1 }]);
    assert.deepEqual(hourOptions(720).map((o) => o.value), [1, 2, 4, 8, 24, 48, 72, 720]);
    assert.deepEqual(hourOptions(72).map((o) => o.label).slice(-2), ['2 days (48 hours)', '3 days (72 hours)']);
    for (const bad of [0, -1, 1.5, '72', null, undefined]) assert.deepEqual(hourOptions(bad).map((o) => o.value), [1]);
  });
  test('the default is 4 hours, or the longest allowed when that is shorter', () => {
    assert.equal(defaultHours(72), 4);
    assert.equal(defaultHours(2), 2);
    assert.equal(defaultHours(1), 1);
  });
  test('field messages', () => {
    assert.deepEqual(overrideFormErrors({ approver: 'Ana', reason: 'CAB approved it' }), {});
    assert.deepEqual(overrideFormErrors({ approver: ' A ', reason: 'too short' }), { approver: 'Enter who approved this.', reason: 'Write at least 10 characters.' });
    assert.deepEqual(overrideFormErrors(), { approver: 'Enter who approved this.', reason: 'Write at least 10 characters.' });
  });
  test('what the override would cover is the blocking rules', () => {
    assert.deepEqual(blockingRules(gate({ issues: [BLOCKER], docs: [] })).map((r) => r.rule), ['NO_OPEN_BLOCKERS', 'RUNBOOK_FRESHNESS']);
    assert.deepEqual(blockingRules(gate()), []);
  });
});

describe('the Record override button and its note', () => {
  test('shown when the engine allows an override and the viewer may record one', () => {
    assert.deepEqual(overrideAction(gate({ issues: [BLOCKER] })), { show: true, note: null });
  });
  test('the viewer lacks permission', () => {
    assert.deepEqual(overrideAction(gate({ issues: [BLOCKER] }, { viewer: { canOverride: false } })), { show: false, note: 'You need Edit issues permission to record an override.' });
    assert.equal(overrideAction(gate({ issues: [BLOCKER] }, { viewer: undefined })).show, false);
  });
  test('the engine says no: its own words explain why, whatever the viewer may do', () => {
    assert.deepEqual(overrideAction(gate({ issues: [BLOCKER], policy: { allowOverrides: false } })), { show: false, note: 'Overrides disabled by policy.' });
    assert.deepEqual(overrideAction(gate({ sources: down('jira') })), { show: false, note: 'A source could not be read. Overrides never cover that.' });
    assert.deepEqual(overrideAction(gate({ policy: { freezeWindows: 'x' } })), { show: false, note: 'A stored policy value is not valid. Overrides never cover that.' });
  });
  test('an override on file that does not cover the failures: say so and offer a new one', () => {
    const g = gate({ issues: [BLOCKER, { ...BLOCKER, key: 'SHIP-8' }], overrides: [OVERRIDE] });
    assert.deepEqual(overrideAction(g), { show: true, note: 'An override is on file but does not cover the current failures. A new override is needed.' });
  });
  test('nothing to offer when the gate is not blocked, overridden included', () => {
    assert.deepEqual(overrideAction(gate()), { show: false, note: null });
    assert.deepEqual(overrideAction(gate({ docs: [{ ...DOC, lastUpdated: at(-60 * 24 * 45) }] })), { show: false, note: null });
    assert.deepEqual(overrideAction(gate({ issues: [BLOCKER], overrides: [OVERRIDE] })), { show: false, note: null });
    assert.deepEqual(overrideAction(undefined), { show: false, note: null });
  });
  test('the engine field is the gate: a viewer flag alone never shows the button', () => {
    const g = gate({ sources: down('jira') }, { viewer: { canOverride: true } });
    assert.equal(g.canOverride, false);
    assert.equal(overrideAction(g).show, false);
  });
});

describe('receipt and history labels', () => {
  test('a run with no receipt, or with the history warning, is shown as not recorded', () => {
    assert.equal(notRecorded(gate()), false);
    assert.equal(notRecorded(gate({}, { receipt: null })), true);
    const warned = gate();
    warned.warnings.push({ rule: 'HISTORY', message: 'This run was not recorded.' });
    assert.equal(notRecorded(warned), true);
  });
  test('short hashes and surfaces', () => {
    assert.equal(shortHash('0123456789abcdef0123'), '0123456789ab');
    assert.equal(shortHash(null), '');
    assert.equal(viaLabel('panel'), 'Issue panel');
    assert.equal(viaLabel('mcp'), 'Agent or MCP client');
    assert.equal(viaLabel('validator'), 'Workflow validator');
    assert.equal(viaLabel('constructor'), 'Unknown');
  });
});

describe('what changed', () => {
  const scope = { projectKey: 'SHIP', issueKey: 'SHIP-1', releaseTag: null, serviceName: 'payments' };
  const run = (over) => {
    const i = input(over);
    return describeRun(evaluateGate(i), { scope, input: i });
  };
  const lines = (a, b) => changeLines(diffRuns(run(a), run(b))).map((l) => `${l.kind}: ${l.text}`);

  test('first run, and no change, give no lines', () => {
    assert.deepEqual(changeLines(diffRuns(undefined, run({}))), []);
    assert.deepEqual(lines({}, { now: at(5) }), []);
    assert.deepEqual(changeLines(null), []);
  });
  test('verdict first, then evidence and rule changes, the score last', () => {
    assert.deepEqual(lines({}, { issues: [BLOCKER] }), [
      'verdict: Verdict changed from Clear to Blocked.',
      'added: New: SHIP-7 (No open blockers).',
      'rule: No open blockers: Pass to Blocked.',
      'score: Score 100 to 60.',
    ]);
  });
  test('evidence cleared, and an override starting and ending', () => {
    assert.deepEqual(lines({ issues: [BLOCKER, { ...BLOCKER, key: 'SHIP-8' }] }, { issues: [BLOCKER] }), ['removed: Cleared: SHIP-8 (No open blockers).']);
    assert.deepEqual(lines({ issues: [BLOCKER] }, { issues: [BLOCKER], overrides: [OVERRIDE] }), ['verdict: Verdict changed from Blocked to Overridden.', 'override: Override started.']);
    assert.deepEqual(lines({ issues: [BLOCKER], overrides: [OVERRIDE] }, { issues: [BLOCKER] }), ['verdict: Verdict changed from Overridden to Blocked.', 'override: Override ended.']);
  });
  test('a change of what was checked comes first, because it explains the rest', () => {
    const moved = (over, scopeOver) => {
      const i = input(over);
      return describeRun(evaluateGate(i), { scope: { ...scope, ...scopeOver }, input: i });
    };
    const incident = { key: 'OPS-1', severity: 'P1', services: ['payments'], statusCategory: 'new' };
    const d = diffRuns(run({ incidents: [incident] }), moved({ incidents: [incident], serviceName: 'search' }, { serviceName: 'search' }));
    assert.deepEqual(changeLines(d).map((l) => `${l.kind}: ${l.text}`), [
      'scope: Scope changed: service payments to search.',
      'verdict: Verdict changed from Blocked to Clear.',
      'removed: Cleared: OPS-1 (No active incidents).',
      'rule: No active incidents: Blocked to Pass.',
      'score: Score 60 to 100.',
    ]);
    const release = diffRuns(run({}), moved({}, { releaseTag: 'v2.5.0' }));
    assert.deepEqual(changeLines(release).map((l) => l.text), ['Scope changed: release none to v2.5.0.']);
  });
  test('a policy change and a reason change are named', () => {
    assert.deepEqual(lines({}, { policy: { maxStaleDocDays: 60 } }), ['policy: Policy changed.']);
    const p1 = { key: 'OPS-1', severity: 'P1', services: ['payments'], statusCategory: 'new' };
    assert.deepEqual(lines({ incidents: [p1], policy: { blockOnActiveP1: false } }, { incidents: [{ ...p1, severity: 'P2' }], policy: { blockOnActiveP1: false } }), ['rule: No active incidents: the reason changed.']);
  });
  test('a long list of keys is cut to five with a count', () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ ...BLOCKER, key: `SHIP-${i + 10}` }));
    assert.equal(lines({}, { issues: many })[1], 'added: New: SHIP-10, SHIP-11, SHIP-12, SHIP-13, SHIP-14 and 3 more (No open blockers).');
  });
});

describe('the display module is pure', () => {
  const source = readFileSync(new URL('../src/policy/panel.js', import.meta.url), 'utf8');
  test('it imports the engine only: no Forge module and no crypto reach the UI bundle through it', () => {
    assert.deepEqual([...source.matchAll(/from '([^']+)'/g)].map((m) => m[1]), ['./engine.js']);
  });
});

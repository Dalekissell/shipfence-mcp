// Gate inputs that engine version 1 already handled. The results the version 1 engine gave
// for them are stored in engine-v1-results.json (generated from commit 8550f67) and compared
// in engine.test.js, so later engine versions cannot change an existing verdict, score,
// message or evidence item without a test failing.

const NOW = '2026-12-10T12:00:00.000Z';
const at = (hours) => new Date(Date.parse(NOW) + hours * 3600000).toISOString();
const doc = (ageDays) => ({ id: '1', title: 'Payments rollback runbook', lastUpdated: at(-24 * ageDays), url: 'https://x/wiki/1' });
const base = (over = {}) => ({ target: 'SHIP-1', serviceName: 'payments', now: NOW, issues: [], incidents: [], docs: [doc(3)], overrides: [], ...over });

const A1 = { key: 'A-1', summary: 'SQL injection in login', priority: 'Highest', labels: [], statusCategory: 'new', url: 'https://x/browse/A-1' };
const A2 = { key: 'A-2', summary: 'Secret in logs', priority: 'Low', labels: ['security-critical'], statusCategory: 'indeterminate', url: 'https://x/browse/A-2' };
const DONE = { key: 'A-3', summary: 'Fixed', priority: 'Highest', labels: [], statusCategory: 'done', url: 'https://x/browse/A-3' };
const P1 = { key: 'OPS-1', summary: 'Card processor outage', severity: 'P1', services: ['payments'], statusCategory: 'new', url: 'https://x/browse/OPS-1' };
const P2 = { key: 'OPS-2', summary: 'Slow refunds', priority: 'High', services: ['service:payments'], statusCategory: 'new', url: 'https://x/browse/OPS-2' };
const OTHER = { key: 'OPS-3', summary: 'Search down', severity: 'P1', services: ['search'], statusCategory: 'new' };
const override = (covers, over = {}) => ({ id: 'o1', target: 'SHIP-1', approver: 'Ana', recordedBy: 'acc-1', reason: 'CAB approved hotfix', createdAt: at(-1), expiresAt: at(4), covers, ...over });
const COVER_A1 = [{ rule: 'NO_OPEN_BLOCKERS', code: 'OPEN_BLOCKERS', ids: ['A-1'] }];

export const V1_SITUATIONS = [
  ['clean release', base()],
  ['no service name', base({ serviceName: null })],
  ['one blocker', base({ issues: [A1, DONE] })],
  ['two blockers', base({ issues: [A2, A1] })],
  ['blocker within the allowance', base({ issues: [A1], policy: { maxOpenBlockers: 1 } })],
  ['active P1 and P2', base({ incidents: [P2, P1, OTHER] })],
  ['active P2 only', base({ incidents: [P2] })],
  ['P1 with blocking turned off', base({ incidents: [P1], policy: { blockOnActiveP1: false } })],
  ['P2 with the warning turned off', base({ incidents: [P2], policy: { warnOnActiveP2: false } })],
  ['incident check off', base({ incidents: [P1], policy: { checkIncidents: false } })],
  ['no incident type on the site', base({ sources: { incidents: { ok: true, notApplicable: true } } })],
  ['stale runbook', base({ docs: [doc(45)] })],
  ['no runbook', base({ docs: [] })],
  ['no runbook, not required', base({ docs: [], policy: { requireRollbackRunbook: false } })],
  ['runbook with no date', base({ docs: [{ id: '2', title: 'Rollback', lastUpdated: null }] })],
  ['jira unreadable', base({ sources: { jira: { ok: false, error: 'Jira search returned HTTP 503' } } })],
  ['incidents unreadable', base({ sources: { incidents: { ok: false, error: 'request failed' } } })],
  ['confluence unreadable', base({ sources: { confluence: { ok: false } } })],
  ['every source unreadable', base({ sources: { jira: { ok: false }, incidents: { ok: false }, confluence: { ok: false } } })],
  ['unreadable source, fail open', base({ sources: { jira: { ok: false, error: '503' } }, policy: { failClosed: false } })],
  ['everything failing', base({ issues: [A1, A2], incidents: [P1], docs: [] })],
  ['override covers the blocker', base({ issues: [A1], overrides: [override(COVER_A1)] })],
  ['override does not cover a new blocker', base({ issues: [A1, A2], overrides: [override(COVER_A1)] })],
  ['override on file, not needed', base({ overrides: [override(COVER_A1)] })],
  ['override expired', base({ issues: [A1], overrides: [override(COVER_A1, { expiresAt: at(-0.5) })] })],
  ['override for another target', base({ issues: [A1], overrides: [override(COVER_A1, { target: 'SHIP-2' })] })],
  ['overrides disabled by policy', base({ issues: [A1], overrides: [override(COVER_A1)], policy: { allowOverrides: false } })],
  ['override never covers an unreadable source', base({ sources: { jira: { ok: false } }, overrides: [override([{ rule: 'NO_OPEN_BLOCKERS', code: 'SOURCE_UNAVAILABLE', ids: [] }])] })],
  ['invalid stored values for version 1 keys', base({ policy: { maxOpenBlockers: -1, blockerLabels: [], failClosed: 'no', unknownKey: 1 } })],
  ['project target with a stale runbook warning', base({ target: 'release:SHIP:v2.4.0', docs: [doc(31)], incidents: [P2] })],
].map(([name, input]) => ({ name, input }));

/**
 * A result with everything added since version 1 taken out: the two new rules, the `kind` on
 * evidence items, `canOverride`, the two new policy keys, `source` and `error` on a rule
 * whose source could not be read, and `createdAt` on the override. What is left must equal
 * the version 1 result exactly.
 */
export function asVersion1(result) {
  const { canOverride, ...rest } = result;
  const { freezeWindows, maxUnfinishedIssues, ...policy } = rest.policy;
  const withoutCreatedAt = ({ createdAt, ...override }) => override;
  return {
    ...rest,
    policy,
    override: rest.override ? withoutCreatedAt(rest.override) : rest.override,
    rules: rest.rules
      .filter((r) => r.rule !== 'CHANGE_FREEZE' && r.rule !== 'RELEASE_SCOPE_COMPLETE')
      .map(({ source, error, ...r }) => ({ ...r, evidence: r.evidence.map(({ kind, ...e }) => e) })),
  };
}

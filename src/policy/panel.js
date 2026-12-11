// What the gate screens show for a result: labels, ordering, counts, times and the lines of
// "what changed". The screens (frontend/) lay these out and decide nothing themselves.
//
// Pure: no Forge imports, no crypto, no clock. Every time-based helper takes `now`, so a
// countdown is arithmetic on two times the engine already returned. Nothing here feeds back
// into a verdict.

import { CODE, RULES, STATUS } from './engine.js';

export const RULE_NAMES = Object.freeze({
  NO_OPEN_BLOCKERS: 'No open blockers',
  NO_ACTIVE_INCIDENTS: 'No active incidents',
  RUNBOOK_FRESHNESS: 'Rollback runbook fresh',
  CHANGE_FREEZE: 'No change freeze',
  RELEASE_SCOPE_COMPLETE: 'Release scope complete',
  OVERRIDE_CHECK: 'Override check',
});
export const ruleName = (rule) => (Object.hasOwn(RULE_NAMES, rule) ? RULE_NAMES[rule] : String(rule));

// The policy page's label for each setting. Engine messages name a setting by its key; on a
// screen the key is shown as the label an admin will look for. test/panel.test.js checks
// these against the policy page.
export const POLICY_LABELS = Object.freeze({
  maxOpenBlockers: 'Open blockers allowed',
  blockerPriorities: 'Blocker priorities',
  blockerLabels: 'Blocker labels',
  checkIncidents: 'Check incidents',
  blockOnActiveP1: 'Block on an active P1 incident',
  warnOnActiveP2: 'Warn on an active P2 incident',
  incidentIssueTypes: 'Incident issue types',
  incidentProjectKeys: 'Incident projects',
  requireRollbackRunbook: 'Require a rollback runbook',
  maxStaleDocDays: 'Runbook is stale after (days)',
  maxUnfinishedIssues: 'Unfinished issues allowed in a release',
  allowOverrides: 'Allow audited overrides',
  allowMcpOverrides: 'Allow overrides through MCP',
  maxOverrideHours: 'Longest override (hours)',
  failClosed: 'Block when a source cannot be read',
  freezeWindows: 'Change freeze windows',
});
const POLICY_KEY = new RegExp(`\\b(${Object.keys(POLICY_LABELS).join('|')})\\b`, 'g');
const COUNTED = /(\d+)((?: [A-Za-z0-9/-]+)+?)\(s\)/g;

/**
 * An engine message as a screen shows it: "1 issue(s)" becomes "1 issue", "3 day(s)" becomes
 * "3 days", and a policy key becomes the policy page's label for it. Wording only. The
 * engine's own strings are not changed: other callers and stored results depend on them.
 */
export function displayText(message) {
  if (typeof message !== 'string') return '';
  const reword = (part) => part.replace(COUNTED, (_, n, words) => `${n}${words}${n === '1' ? '' : 's'}`).replace(POLICY_KEY, (key) => `"${POLICY_LABELS[key]}"`);
  // A name the engine put in quotes (a release, a service, a freeze) is left exactly as it is.
  return message
    .split(/("[^"]*")/)
    .map((part, i) => (i % 2 === 1 ? part : reword(part)))
    .join('');
}

const PAGE_AGE = /\((\d+) day\(s\) old\)$/;
/** An evidence label as shown. Only the age the engine adds to a page is reworded; issue text is never touched. */
export function evidenceLabel(e) {
  const label = typeof e?.label === 'string' ? e.label : String(e?.id ?? '');
  return e?.kind === 'page' ? label.replace(PAGE_AGE, (_, n) => `(${n} ${n === '1' ? 'day' : 'days'} old)`) : label;
}

// ---------------------------------------------------------------------------
// Verdict
// ---------------------------------------------------------------------------
const VIEWS = Object.freeze({
  blocked: { key: 'blocked', title: 'BLOCKED', lozenge: 'Blocked' },
  warn: { key: 'warn', title: 'WARN', lozenge: 'Warn' },
  clear: { key: 'clear', title: 'CLEAR TO SHIP', lozenge: 'Clear' },
  overridden: { key: 'overridden', title: 'CLEAR TO SHIP (OVERRIDDEN)', lozenge: 'Overridden' },
});

/** How a verdict is named. Anything that is not a known verdict is shown as blocked. */
export function verdictView({ verdict, overridden = false } = {}) {
  if (verdict === STATUS.PASS) return overridden ? VIEWS.overridden : VIEWS.clear;
  if (verdict === STATUS.WARN) return VIEWS.warn;
  return VIEWS.blocked;
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------
const NOT_CHECKED = [CODE.INCIDENT_CHECK_OFF, CODE.RELEASE_SCOPE_NOT_CHECKED];
const STATUS_WORDS = { PASS: 'Pass', WARN: 'Warn', BLOCK: 'Blocked' };
const SOURCE_NAMES = { jira: 'Jira issues', incidents: 'incidents', confluence: 'Confluence', release: "the issue's fix version name" };
const sourceName = (rule) => (Object.hasOwn(SOURCE_NAMES, rule?.source) ? SOURCE_NAMES[rule.source] : 'a source');
// What to do about it. The setup check on the ShipFence policy page has a row for each
// source named here (policy/health.js), so the advice points at something that is there.
// A fix version name is fixed on the version itself.
const sourceAdvice = (rule) =>
  rule?.source === 'release'
    ? 'Give the fix version a name with letters or numbers.'
    : `Ask a Jira admin to run the setup check on the ShipFence policy page. It shows whether ShipFence can read ${sourceName(rule)}.`;

/** `unverified` (a source could not be read), `blocked`, `warn`, `off` (not checked) or `pass`. */
export function ruleKind(rule) {
  if (rule?.code === CODE.SOURCE_UNAVAILABLE) return 'unverified';
  if (rule?.status === STATUS.BLOCK) return 'blocked';
  if (rule?.status === STATUS.WARN) return 'warn';
  if (rule?.status === STATUS.PASS && NOT_CHECKED.includes(rule.code)) return 'off';
  // A status this screen does not know is never drawn as a pass.
  return rule?.status === STATUS.PASS ? 'pass' : 'blocked';
}

export const ruleLozenge = (rule) => ({ unverified: 'Could not verify', blocked: 'Blocked', warn: 'Warn', off: 'Not checked', pass: 'Pass' })[ruleKind(rule)];

// Worst first: could not verify and blocking, blocking, could not verify and warning,
// warning, then everything else. Within a rank the engine's rule order is kept.
function rank(rule) {
  const unverified = rule?.code === CODE.SOURCE_UNAVAILABLE;
  if (rule?.status === STATUS.PASS) return 4;
  if (rule?.status === STATUS.WARN) return unverified ? 2 : 3;
  return unverified ? 0 : 1;
}

/** The rule cards, worst first. The override check is not a card: it is the strip or the footer note. */
export function cardRules(gate) {
  return (gate?.rules || [])
    .filter((r) => r.rule !== RULES.OVERRIDE_CHECK)
    .map((r, i) => ({ r, i }))
    .sort((a, b) => rank(a.r) - rank(b.r) || a.i - b.i)
    .map(({ r }) => r);
}

/** Body text for a rule whose source could not be read, and the error on its own line. */
export function unverifiedText(rule) {
  const source = sourceName(rule);
  const body =
    rule?.status === STATUS.BLOCK
      ? `ShipFence could not read ${source}, so it cannot say this check passes. No override can cover this. ${sourceAdvice(rule)}`
      : `ShipFence could not read ${source}. Policy treats this as a warning, not a block.`;
  return { body, error: typeof rule?.error === 'string' && rule.error !== '' ? `Error: ${rule.error}` : null };
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const warningCount = (gate) => (gate?.rules || []).filter((r) => r.status === STATUS.WARN).length;
const failingCount = (gate) => (gate?.rules || []).filter((r) => r.status === STATUS.BLOCK).length;

/** "2 failing, 1 warning". Scope and policy notes are notices, not warnings, and are not counted. */
export function countsLine(gate) {
  const failing = failingCount(gate);
  const warnings = warningCount(gate);
  const warned = warnings === 0 ? 'no warnings' : plural(warnings, 'warning', 'warnings');
  if (gate?.override) return `${failing} failing, covered by an override`;
  if (gate?.verdict === STATUS.PASS) return 'No failures, no warnings';
  if (gate?.verdict === STATUS.WARN) return `No failures, ${warned}`;
  return `${failing} failing, ${warned}`;
}

/** The single most important reason, for the line under the verdict. */
export function topReason(gate, now) {
  if (gate?.override) {
    const left = countdown(gate.override, now);
    return left.ended ? `Override by ${gate.override.approver}. It has ended.` : `Override by ${gate.override.approver}. Ends in ${left.remaining}.`;
  }
  const cards = cardRules(gate);
  const first = cards[0];
  if (!first || rank(first) === 4) {
    // A check that did not run did not pass. Say how many were left out.
    const skipped = cards.filter((r) => ruleKind(r) === 'off').length;
    return skipped === 0 ? 'All checks passed.' : `All checks that ran passed. ${skipped} not checked.`;
  }
  if (ruleKind(first) !== 'unverified') return displayText(first.message);
  return first.status === STATUS.BLOCK
    ? `Could not verify ${sourceName(first)}. The release is blocked until ShipFence can read it.`
    : `Could not verify ${sourceName(first)}. Policy treats this as a warning.`;
}

// ---------------------------------------------------------------------------
// Notices
// ---------------------------------------------------------------------------
const messagesFor = (gate, rule) => (gate?.warnings || []).filter((w) => w.rule === rule).map((w) => w.message);
export const scopeNotes = (gate) => messagesFor(gate, 'SCOPE');
export const policyNotes = (gate) => messagesFor(gate, 'POLICY_CONFIG').map(displayText);
/** True when the run has no receipt because it could not be recorded. */
export const notRecorded = (gate) => messagesFor(gate, 'HISTORY').length > 0 || !gate?.receipt;

/** What was checked, in words, and whether the check could be narrowed. */
export function scopeText(scope) {
  if (!scope) return null;
  const parts = [scope.issueKey || scope.projectKey];
  parts.push(scope.releaseTag ? `release ${scope.releaseTag}` : 'all open issues in the project');
  parts.push(scope.serviceName ? `service ${scope.serviceName}` : 'any service');
  return { line: `Checked: ${parts.join(', ')}`, wide: Boolean(scope.issueKey) && (!scope.releaseTag || !scope.serviceName) };
}

// ---------------------------------------------------------------------------
// Times
// ---------------------------------------------------------------------------
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ms = (v) => (v instanceof Date ? v.getTime() : typeof v === 'number' ? v : Date.parse(v));

/** "18:00 UTC": the time of day, for beside a relative time. */
export function utcTime(iso) {
  const t = ms(iso);
  return Number.isFinite(t) ? `${new Date(t).toISOString().slice(11, 16)} UTC` : '';
}

/** "2026-12-10 18:00 UTC". */
export function utcLabel(iso) {
  const t = ms(iso);
  if (!Number.isFinite(t)) return '';
  const text = new Date(t).toISOString();
  return `${text.slice(0, 10)} ${text.slice(11, 16)} UTC`;
}

/** "2 h 14 min", "14 min", "3 d 2 h". Under a minute is "under a minute". */
export function durationLabel(span) {
  if (!Number.isFinite(span) || span < MINUTE) return 'under a minute';
  const days = Math.floor(span / DAY);
  const hours = Math.floor((span % DAY) / HOUR);
  const minutes = Math.floor((span % HOUR) / MINUTE);
  if (days > 0) return hours > 0 ? `${days} d ${hours} h` : `${days} d`;
  if (hours > 0) return minutes > 0 ? `${hours} h ${minutes} min` : `${hours} h`;
  return `${minutes} min`;
}

/** "just now", "3 min ago", "2 h ago", "4 d ago". */
export function relativeTime(iso, now) {
  const span = ms(now) - ms(iso);
  if (!Number.isFinite(span)) return '';
  if (span < MINUTE) return 'just now';
  if (span < HOUR) return `${Math.floor(span / MINUTE)} min ago`;
  if (span < DAY) return `${Math.floor(span / HOUR)} h ago`;
  return `${Math.floor(span / DAY)} d ago`;
}

/**
 * The override's time left, for display. `fraction` is the share of its life still to run,
 * or null when the start is not known. The engine decides whether an override applies; this
 * only words the two times it returned.
 */
export function countdown(override, now) {
  const end = ms(override?.expiresAt);
  const start = ms(override?.createdAt);
  const left = end - ms(now);
  if (!Number.isFinite(left)) return { ended: false, remaining: '', label: 'Override on file.', fraction: null };
  if (left <= 0) return { ended: true, remaining: '', label: 'Override has ended. Re-run gate to see the current verdict.', fraction: 0 };
  const remaining = durationLabel(left);
  const whole = end - start;
  return {
    ended: false,
    remaining,
    label: `Override ends in ${remaining}`,
    fraction: Number.isFinite(whole) && whole > 0 ? Math.max(0, Math.min(1, left / whole)) : null,
  };
}

// ---------------------------------------------------------------------------
// Override form
// ---------------------------------------------------------------------------
const HOUR_CHOICES = [1, 2, 4, 8, 24, 48, 72];
const hoursText = (h) => (h === 1 ? '1 hour' : h >= 48 && h % 24 === 0 ? `${h / 24} days (${h} hours)` : `${h} hours`);

/** Choices for "Ends after", none longer than the policy allows, the longest always offered. */
export function hourOptions(maxOverrideHours) {
  const max = Number.isInteger(maxOverrideHours) && maxOverrideHours >= 1 ? maxOverrideHours : 1;
  return [...new Set([...HOUR_CHOICES.filter((h) => h <= max), max])].sort((a, b) => a - b).map((h) => ({ label: hoursText(h), value: h }));
}

export const defaultHours = (maxOverrideHours) => {
  const values = hourOptions(maxOverrideHours).map((o) => o.value);
  return values.includes(4) ? 4 : values[values.length - 1];
};

/** Messages for the override form's own fields. The resolver validates again before saving. */
export function overrideFormErrors({ approver, reason } = {}) {
  const errors = {};
  if (typeof approver !== 'string' || approver.trim().length < 2) errors.approver = 'Enter who approved this.';
  if (typeof reason !== 'string' || reason.trim().length < 10) errors.reason = 'Write at least 10 characters.';
  return errors;
}

const NO_OVERRIDE = 'No active override.';
const NEEDS_PERMISSION = 'You need Edit issues permission to record an override.';

/**
 * Whether to offer "Record override", and the note that explains its absence. The engine
 * decides whether an override can be recorded (`canOverride`) and words the reason in the
 * override check; the viewer's own permission comes from the resolver.
 */
export function overrideAction(gate) {
  if (gate?.verdict !== STATUS.BLOCK) return { show: false, note: null };
  const said = (gate.rules || []).find((r) => r.rule === RULES.OVERRIDE_CHECK)?.message || null;
  const note = said && said !== NO_OVERRIDE ? said : null;
  if (gate.canOverride !== true) return { show: false, note };
  if (gate.viewer?.canOverride !== true) return { show: false, note: NEEDS_PERMISSION };
  return { show: true, note };
}

/** The rules an override would cover, for the list in the override form. */
export const blockingRules = (gate) => cardRules(gate).filter((r) => r.status === STATUS.BLOCK);

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------
const VIA_LABELS = { panel: 'Issue panel', mcp: 'Agent or MCP client', rovo: 'Rovo agent', validator: 'Workflow validator', board: 'Release board' };
export const viaLabel = (via) => (Object.hasOwn(VIA_LABELS, via) ? VIA_LABELS[via] : 'Unknown');

/** The first characters of a fingerprint, for places too narrow for all 64. */
export const shortHash = (hash, length = 12) => (typeof hash === 'string' ? hash.slice(0, length) : '');

const VERDICT_WORDS = { BLOCK: 'Blocked', WARN: 'Warn', PASS: 'Clear', 'PASS (OVERRIDDEN)': 'Overridden' };
const word = (table, value) => (Object.hasOwn(table, value) ? table[value] : String(value));
const MAX_IDS = 5;
const idList = (ids) => (ids.length > MAX_IDS ? `${ids.slice(0, MAX_IDS).join(', ')} and ${ids.length - MAX_IDS} more` : ids.join(', '));

/**
 * The lines of "what changed" from a `diffRuns` result, most important first, the score
 * last. Each is `{ kind, text }`. Records keep ids only, so a line names keys, never titles.
 */
export function changeLines(diff) {
  if (!diff || diff.first || !diff.changed) return [];
  const lines = [];
  // What was checked comes first: it explains every line under it.
  const named = (v) => (v === null || v === undefined ? 'none' : String(v));
  if (diff.scope?.releaseTag) lines.push({ kind: 'scope', text: `Scope changed: release ${named(diff.scope.releaseTag.from)} to ${named(diff.scope.releaseTag.to)}.` });
  if (diff.scope?.serviceName) lines.push({ kind: 'scope', text: `Scope changed: service ${named(diff.scope.serviceName.from)} to ${named(diff.scope.serviceName.to)}.` });
  if (diff.verdict) lines.push({ kind: 'verdict', text: `Verdict changed from ${word(VERDICT_WORDS, diff.verdict.from)} to ${word(VERDICT_WORDS, diff.verdict.to)}.` });
  if (diff.override === 'started') lines.push({ kind: 'override', text: 'Override started.' });
  if (diff.override === 'ended') lines.push({ kind: 'override', text: 'Override ended.' });
  if (diff.override === 'replaced') lines.push({ kind: 'override', text: 'Override replaced by a new one.' });
  for (const r of diff.rules || []) {
    if (r.rule === RULES.OVERRIDE_CHECK) continue;
    const name = ruleName(r.rule);
    if (r.added.length) lines.push({ kind: 'added', text: `New: ${idList(r.added)} (${name}).` });
    if (r.removed.length) lines.push({ kind: 'removed', text: `Cleared: ${idList(r.removed)} (${name}).` });
    if (r.status) lines.push({ kind: 'rule', text: `${name}: ${word(STATUS_WORDS, r.status.from)} to ${word(STATUS_WORDS, r.status.to)}.` });
    else if (r.code) lines.push({ kind: 'rule', text: `${name}: the reason changed.` });
  }
  if (diff.policyChanged) lines.push({ kind: 'policy', text: 'Policy changed.' });
  if (diff.score) lines.push({ kind: 'score', text: `Score ${diff.score.from} to ${diff.score.to}.` });
  return lines;
}

// ShipFence deterministic policy engine.
//
// Pure functions only: no Forge imports, no network, no Date.now(). The caller passes the
// clock (`now`) and normalised evidence, so the same inputs always give the same verdict.
// No LLM is involved in pass/warn/block.

import { normalizePolicy, utcInstant } from './defaults.js';

// Version 2 added the change-freeze and release-scope rules. Results for situations that
// version 1 already covered are unchanged.
export const ENGINE_VERSION = 2;

// Listed in evaluation order. The order is fixed: it is part of the result.
export const RULES = Object.freeze({
  NO_OPEN_BLOCKERS: 'NO_OPEN_BLOCKERS',
  NO_ACTIVE_INCIDENTS: 'NO_ACTIVE_INCIDENTS',
  RUNBOOK_FRESHNESS: 'RUNBOOK_FRESHNESS',
  CHANGE_FREEZE: 'CHANGE_FREEZE',
  RELEASE_SCOPE_COMPLETE: 'RELEASE_SCOPE_COMPLETE',
  OVERRIDE_CHECK: 'OVERRIDE_CHECK',
});

// What an evidence item points at. Only `issue` ids are Jira issue keys: redaction and
// per-caller visibility checks act on those and on nothing else (policy/redact.js).
export const KIND = Object.freeze({ ISSUE: 'issue', PAGE: 'page', WINDOW: 'window' });

export const STATUS = Object.freeze({ PASS: 'PASS', WARN: 'WARN', BLOCK: 'BLOCK' });

// Why a rule blocked or warned. Overrides are bound to these (see overrideCovers).
export const CODE = Object.freeze({
  OK: 'OK',
  SOURCE_UNAVAILABLE: 'SOURCE_UNAVAILABLE',
  NO_INCIDENT_TYPE: 'NO_INCIDENT_TYPE',
  INCIDENT_CHECK_OFF: 'INCIDENT_CHECK_OFF',
  OPEN_BLOCKERS: 'OPEN_BLOCKERS',
  ACTIVE_P1: 'ACTIVE_P1',
  ACTIVE_P2: 'ACTIVE_P2',
  NO_RUNBOOK: 'NO_RUNBOOK',
  STALE_RUNBOOK: 'STALE_RUNBOOK',
  FREEZE_ACTIVE: 'FREEZE_ACTIVE',
  UNFINISHED_WORK: 'UNFINISHED_WORK',
  RELEASE_SCOPE_NOT_CHECKED: 'RELEASE_SCOPE_NOT_CHECKED',
  POLICY_INVALID: 'POLICY_INVALID',
});

/**
 * Reasons an override can never excuse. Nobody can accept a risk they cannot see (an
 * unreadable source), and an invalid stored policy value is fixed on the policy page, not
 * waved through release by release. This is the one place that decides it: coverage, the
 * override check and `canOverride` on the result all read this list.
 */
export const NEVER_COVERABLE = Object.freeze([CODE.SOURCE_UNAVAILABLE, CODE.POLICY_INVALID]);
const neverCoverable = (r) => NEVER_COVERABLE.includes(r.code);

// Score penalties per rule outcome. Fixed table so the score is reproducible.
export const PENALTY = Object.freeze({ BLOCK: 40, WARN: 15, PASS: 0 });

const DAY_MS = 24 * 60 * 60 * 1000;
const NEXT_FREEZE_NOTICE_MS = 7 * DAY_MS;

const lower = (s) => String(s ?? '').trim().toLowerCase();
const isDone = (item) => lower(item.statusCategory) === 'done';

function toTime(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value !== 'string' && typeof value !== 'number') return NaN;
  return new Date(value).getTime();
}

function sourceFailed(sources, name) {
  const s = sources && sources[name];
  return Boolean(s && s.ok === false);
}

function failedSourceResult(rule, name, sources, policy) {
  const error = (sources[name] && sources[name].error) || 'unknown error';
  return {
    rule,
    status: policy.failClosed ? STATUS.BLOCK : STATUS.WARN,
    code: CODE.SOURCE_UNAVAILABLE,
    message: `Could not verify: ${name} lookup failed (${error}).`,
    evidence: [],
    // Which read failed and why, as separate fields, so a screen does not have to take the
    // message apart. The message itself is unchanged.
    source: name,
    error,
  };
}

const issueEvidence = (i) => ({
  kind: KIND.ISSUE,
  id: String(i.key),
  safeLabel: String(i.key),
  label: `${i.key}: ${i.summary ?? ''}`.trim(),
  url: i.url ?? null,
});

function invalidPolicyResult(rule, key) {
  return {
    rule,
    status: STATUS.BLOCK,
    code: CODE.POLICY_INVALID,
    message: `The stored policy value for ${key} is not valid, so this rule blocks. A Jira admin must correct it on the ShipFence policy page.`,
    evidence: [],
  };
}

// An evidence id is returned to every caller and kept in history, so it must never be text a
// person wrote. A page with no id gets this in its place, never its title.
const NO_PAGE_ID = 'runbook';

/** Map a priority name or label set to an incident severity (P1..P4) or null. */
export function normalizeSeverity({ severity, priority, labels } = {}) {
  const direct = String(severity ?? '').trim().toUpperCase();
  if (/^P[1-4]$/.test(direct)) return direct;
  for (const label of labels || []) {
    const m = /^(?:p|sev|sev-|severity-)([1-4])$/i.exec(String(label).trim());
    if (m) return `P${m[1]}`;
  }
  const byPriority = { highest: 'P1', blocker: 'P1', critical: 'P1', high: 'P2', medium: 'P3', low: 'P4', lowest: 'P4' };
  return byPriority[lower(priority)] || null;
}

// ---------------------------------------------------------------------------
// Rule 1: NO_OPEN_BLOCKERS
// ---------------------------------------------------------------------------
export function isBlockerIssue(issue, policy) {
  const prio = lower(issue.priority);
  const labels = (issue.labels || []).map(lower);
  const prioHit = policy.blockerPriorities.some((p) => lower(p) === prio);
  const labelHit = policy.blockerLabels.some((l) => labels.includes(lower(l)));
  return prioHit || labelHit;
}

export function evaluateBlockers(issues, policy, sources = {}) {
  const rule = RULES.NO_OPEN_BLOCKERS;
  if (sourceFailed(sources, 'jira')) return failedSourceResult(rule, 'jira', sources, policy);

  const open = (issues || [])
    .filter((i) => !isDone(i) && isBlockerIssue(i, policy))
    .sort((a, b) => String(a.key).localeCompare(String(b.key)));
  const evidence = open.map(issueEvidence);

  if (open.length === 0) {
    return { rule, status: STATUS.PASS, code: CODE.OK, message: 'No open blocker or security-critical issues.', evidence };
  }
  if (open.length > policy.maxOpenBlockers) {
    return {
      rule,
      status: STATUS.BLOCK,
      code: CODE.OPEN_BLOCKERS,
      message: `${open.length} open blocker issue(s); policy allows ${policy.maxOpenBlockers}.`,
      evidence,
    };
  }
  return {
    rule,
    status: STATUS.WARN,
    code: CODE.OPEN_BLOCKERS,
    message: `${open.length} open blocker issue(s), within the allowance of ${policy.maxOpenBlockers}.`,
    evidence,
  };
}

// ---------------------------------------------------------------------------
// Rule 2: NO_ACTIVE_INCIDENTS
// ---------------------------------------------------------------------------
export function incidentMatchesService(incident, serviceName) {
  if (!serviceName) return true;
  const want = lower(serviceName);
  const services = (incident.services || []).map(lower);
  return services.includes(want) || services.includes(`service:${want}`);
}

export function evaluateIncidents(incidents, policy, serviceName, sources = {}) {
  const rule = RULES.NO_ACTIVE_INCIDENTS;
  if (!policy.checkIncidents) {
    return { rule, status: STATUS.PASS, code: CODE.INCIDENT_CHECK_OFF, message: 'Not checked: the incident check is turned off in policy.', evidence: [] };
  }
  if (sourceFailed(sources, 'incidents')) return failedSourceResult(rule, 'incidents', sources, policy);
  if (sources.incidents && sources.incidents.notApplicable) {
    // No issue type named in incidentIssueTypes exists. That is either a site without
    // incidents or a misspelt type name, and the gate cannot tell which. It never passes
    // silently: it warns until an admin fixes the names or turns the check off.
    return {
      rule,
      status: STATUS.WARN,
      code: CODE.NO_INCIDENT_TYPE,
      message:
        'Incidents were not checked: no issue type named in incidentIssueTypes exists on this site. Correct the names, or turn off the incident check, on the ShipFence policy page.',
      evidence: [],
    };
  }

  const active = (incidents || [])
    .filter((i) => !isDone(i) && incidentMatchesService(i, serviceName))
    .map((i) => ({ ...i, severity: normalizeSeverity(i) }))
    .sort((a, b) => String(a.key).localeCompare(String(b.key)));

  const p1 = active.filter((i) => i.severity === 'P1');
  const p2 = active.filter((i) => i.severity === 'P2');
  const scope = serviceName ? ` for service "${serviceName}"` : '';
  const ev = (list) => list.map((i) => ({ kind: KIND.ISSUE, id: String(i.key), safeLabel: `${i.key} [${i.severity}]`, label: `${i.key} [${i.severity}]: ${i.summary ?? ''}`.trim(), url: i.url ?? null }));

  if (p1.length > 0 && policy.blockOnActiveP1) {
    return { rule, status: STATUS.BLOCK, code: CODE.ACTIVE_P1, message: `${p1.length} active P1 incident(s)${scope}.`, evidence: ev([...p1, ...p2]) };
  }
  if (p1.length > 0) {
    return { rule, status: STATUS.WARN, code: CODE.ACTIVE_P1, message: `${p1.length} active P1 incident(s)${scope} (blocking disabled by policy).`, evidence: ev([...p1, ...p2]) };
  }
  if (p2.length > 0 && policy.warnOnActiveP2) {
    return { rule, status: STATUS.WARN, code: CODE.ACTIVE_P2, message: `${p2.length} active P2 incident(s)${scope}.`, evidence: ev(p2) };
  }
  return { rule, status: STATUS.PASS, code: CODE.OK, message: `No active P1/P2 incidents${scope}.`, evidence: [] };
}

// ---------------------------------------------------------------------------
// Rule 3: RUNBOOK_FRESHNESS
// ---------------------------------------------------------------------------
export function docAgeDays(doc, now) {
  const t = toTime(doc.lastUpdated);
  if (Number.isNaN(t)) return Infinity;
  return Math.max(0, Math.floor((toTime(now) - t) / DAY_MS));
}

export function evaluateRunbook(docs, policy, now, sources = {}) {
  const rule = RULES.RUNBOOK_FRESHNESS;
  if (sourceFailed(sources, 'confluence')) return failedSourceResult(rule, 'confluence', sources, policy);

  const list = (docs || [])
    .map((d) => ({ ...d, ageDays: docAgeDays(d, now) }))
    .sort((a, b) => a.ageDays - b.ageDays || String(a.title).localeCompare(String(b.title)));

  if (list.length === 0) {
    return policy.requireRollbackRunbook
      ? { rule, status: STATUS.BLOCK, code: CODE.NO_RUNBOOK, message: 'No rollback runbook found in Confluence.', evidence: [] }
      : { rule, status: STATUS.PASS, code: CODE.OK, message: 'No runbook found; not required by policy.', evidence: [] };
  }

  const freshest = list[0];
  const age = Number.isFinite(freshest.ageDays) ? `${freshest.ageDays} day(s) old` : 'last-updated date unknown';
  const evidence = [{ kind: KIND.PAGE, id: String(freshest.id ?? NO_PAGE_ID), safeLabel: `Runbook page (${age})`, label: `${freshest.title} (${age})`, url: freshest.url ?? null }];

  if (freshest.ageDays > policy.maxStaleDocDays) {
    return {
      rule,
      status: STATUS.WARN,
      code: CODE.STALE_RUNBOOK,
      message: `Freshest runbook is stale: ${age}, limit ${policy.maxStaleDocDays} days.`,
      evidence,
    };
  }
  return { rule, status: STATUS.PASS, code: CODE.OK, message: `Runbook found, ${age}.`, evidence };
}

// ---------------------------------------------------------------------------
// Rule 4: CHANGE_FREEZE
// ---------------------------------------------------------------------------
// Window ids are plain ASCII, compared by code unit so the order never depends on a locale.
const byId = (a, b) => (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0);
const utcText = (t) => {
  const iso = new Date(t).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
};

/**
 * A window is active when `from <= now < to`: the start instant is inside the freeze, the
 * end instant is not. All times are UTC. `policyInvalid` is true when the stored
 * freezeWindows value could not be used; the rule then blocks rather than run with no windows.
 */
export function evaluateFreeze(policy, now, policyInvalid = false) {
  const rule = RULES.CHANGE_FREEZE;
  if (policyInvalid) return invalidPolicyResult(rule, 'freezeWindows');

  const t = toTime(now);
  if (!Array.isArray(policy.freezeWindows)) return invalidPolicyResult(rule, 'freezeWindows');
  const windows = policy.freezeWindows
    .map((w) => ({ ...w, fromMs: utcInstant(w?.from), toMs: utcInstant(w?.to) }))
    .sort(byId);
  // The engine always passes a normalised policy. A window without two readable instants
  // can only come from a direct call with raw data, and it must not read as "not active".
  if (windows.some((w) => Number.isNaN(w.fromMs) || Number.isNaN(w.toMs))) return invalidPolicyResult(rule, 'freezeWindows');
  const active = windows.filter((w) => w.fromMs <= t && t < w.toMs);

  if (active.length > 0) {
    const named = active.slice(0, 3).map((w) => `"${w.name}" until ${utcText(w.toMs)}`);
    const more = active.length > 3 ? `; and ${active.length - 3} more` : '';
    return {
      rule,
      status: STATUS.BLOCK,
      code: CODE.FREEZE_ACTIVE,
      message:
        active.length === 1
          ? `Change freeze "${active[0].name}" is active until ${utcText(active[0].toMs)}.`
          : `${active.length} change freezes are active: ${named.join('; ')}${more}.`,
      evidence: active.map((w) => ({
        kind: KIND.WINDOW,
        id: String(w.id),
        safeLabel: String(w.id),
        label: `${w.name} (until ${utcText(w.toMs)})`,
        url: null,
      })),
    };
  }

  const next = windows
    .filter((w) => w.fromMs > t && w.fromMs - t <= NEXT_FREEZE_NOTICE_MS)
    .sort((a, b) => a.fromMs - b.fromMs || byId(a, b))[0];
  const message = next
    ? `No change freeze is active. Next: "${next.name}" starts ${utcText(next.fromMs)}.`
    : 'No change freeze is active.';
  return { rule, status: STATUS.PASS, code: CODE.OK, message, evidence: [] };
}

// ---------------------------------------------------------------------------
// Rule 5: RELEASE_SCOPE_COMPLETE
// ---------------------------------------------------------------------------
export const RELEASE_NAME_MAX = 255;
// Control characters (C0, DEL, C1), line and paragraph separators, and the characters that
// reorder text.
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/**
 * A fix version name as this rule compares and prints it: unprintable characters removed,
 * trimmed, at most 255 characters. Empty when nothing usable is left. The result is only
 * ever compared in code and shown in a message. It is never put in a query.
 */
export function releaseName(value) {
  if (typeof value !== 'string') return '';
  return [...value.replace(UNPRINTABLE, '').trim()].slice(0, RELEASE_NAME_MAX).join('');
}

// The whole name must match, after the same clean-up and case folding on both sides.
const inRelease = (issue, release) => (issue.fixVersions || []).some((v) => lower(releaseName(v)) === lower(release));

/**
 * Open issues that carry the release's fix version, against `maxUnfinishedIssues`. Issues
 * that are in scope only because they are linked to the gated issue do not count. Uses the
 * issues the blocker search already returned, so it adds no Jira call.
 *
 * `releaseTag` is a fix version name. It may be one the gate would not put in a query (see
 * lib/gate.js); here it is only compared with each issue's own fix version names.
 *
 * The gated issue itself is not counted: it is the item being asked about and is open by
 * definition, so counting it would make a limit of 0 impossible to meet. Blockers are
 * different: an open blocker that is the gated issue still blocks (see evaluateBlockers).
 */
export function evaluateReleaseScope(issues, policy, releaseTag, sources = {}, policyInvalid = false, gatedIssueKey = null) {
  const rule = RULES.RELEASE_SCOPE_COMPLETE;
  if (policyInvalid) return invalidPolicyResult(rule, 'maxUnfinishedIssues');

  const notChecked = (why) => ({ rule, status: STATUS.PASS, code: CODE.RELEASE_SCOPE_NOT_CHECKED, message: `Not checked: ${why}`, evidence: [] });
  if (policy.maxUnfinishedIssues === null) return notChecked('no unfinished-work limit is set in policy.');
  // The engine always passes a normalised policy. Anything else here is raw data from a
  // direct call, and a limit that is not a count must not read as "within the limit".
  if (!Number.isInteger(policy.maxUnfinishedIssues) || policy.maxUnfinishedIssues < 0) return invalidPolicyResult(rule, 'maxUnfinishedIssues');
  // The issue has a fix version, but its name could not be read. A limit is set, so this must
  // not read as "no release": it is the same result as any source that could not be read.
  if (sourceFailed(sources, 'release')) return failedSourceResult(rule, 'release', sources, policy);
  if (releaseTag === null || releaseTag === undefined || releaseTag === '') return notChecked('this gate has no release in scope.');
  const release = releaseName(releaseTag);
  if (release === '') {
    return failedSourceResult(rule, 'release', { release: { error: 'the fix version name has no usable characters' } }, policy);
  }
  if (sourceFailed(sources, 'jira')) return failedSourceResult(rule, 'jira', sources, policy);

  const open = (issues || [])
    .filter((i) => !isDone(i) && inRelease(i, release) && !(gatedIssueKey && i.key === gatedIssueKey))
    .sort((a, b) => String(a.key).localeCompare(String(b.key)));
  const limit = policy.maxUnfinishedIssues;
  const apart = gatedIssueKey ? `, not counting ${gatedIssueKey}` : '';

  if (open.length > limit) {
    return {
      rule,
      status: STATUS.BLOCK,
      code: CODE.UNFINISHED_WORK,
      message: `${open.length} unfinished issue(s) in release "${release}"${apart}; policy allows ${limit}.`,
      evidence: open.map(issueEvidence),
    };
  }
  return {
    rule,
    status: STATUS.PASS,
    code: CODE.OK,
    message: `${open.length} unfinished issue(s) in release "${release}"${apart}, within the limit of ${limit}.`,
    evidence: [],
  };
}

// ---------------------------------------------------------------------------
// Rule 6: OVERRIDE_CHECK
// ---------------------------------------------------------------------------
export function isOverrideValid(override, target, now) {
  if (!override || typeof override !== 'object') return false;
  if (!override.approver || !override.reason) return false;
  if (lower(override.target) !== lower(target)) return false;
  const created = toTime(override.createdAt);
  const expires = toTime(override.expiresAt);
  const t = toTime(now);
  if ([created, expires, t].some(Number.isNaN)) return false;
  // Valid from creation up to, but not including, the expiry instant.
  return created <= t && t < expires && created < expires;
}

/**
 * What an override is allowed to excuse: the blocking results at the moment it was approved.
 * Stored on the override as `covers: [{ rule, code, ids }]`.
 *
 * A source that could not be read is never coverable. Nobody can accept a risk they cannot
 * see, and such an override would also excuse every later outage. Whether an unreadable
 * source blocks at all is a policy decision (`failClosed`), not a per-release exception.
 * An invalid stored policy value is never coverable either (see NEVER_COVERABLE).
 */
export function coverageFor(ruleResults) {
  return (ruleResults || [])
    .filter((r) => r.status === STATUS.BLOCK && !neverCoverable(r))
    .map((r) => ({ rule: r.rule, code: r.code, ids: r.evidence.map((e) => e.id).sort() }));
}

/**
 * True when every current blocking result was already blocking, for the same reason and
 * with no new evidence, when the override was approved. An override for one open bug never
 * excuses a second bug, a new incident, or a different kind of failure.
 */
export function overrideCovers(override, ruleResults) {
  const covers = Array.isArray(override?.covers) ? override.covers : [];
  const blocking = (ruleResults || []).filter((r) => r.status === STATUS.BLOCK);
  if (blocking.length === 0) return false;
  return blocking.every((r) => {
    if (neverCoverable(r)) return false;
    const c = covers.find((x) => x && x.rule === r.rule && x.code === r.code);
    if (!c) return false;
    const allowed = new Set(Array.isArray(c.ids) ? c.ids : []);
    return r.evidence.every((e) => allowed.has(e.id));
  });
}

/**
 * The valid override that covers the current failures and runs longest, or null.
 * Ties break on id for determinism.
 */
export function findActiveOverride(overrides, target, now, ruleResults) {
  const valid = (overrides || []).filter((o) => isOverrideValid(o, target, now) && overrideCovers(o, ruleResults));
  valid.sort((a, b) => toTime(b.expiresAt) - toTime(a.expiresAt) || String(a.id).localeCompare(String(b.id)));
  return valid[0] || null;
}

/**
 * Why an override cannot be recorded on this gate result right now, in plain words, or null
 * when it can. It reads `canOverride`, so the panel form, the MCP tool and the record path
 * all follow the one decision made in evaluateGate.
 */
export function overrideRefusal(result) {
  if (result && result.canOverride === true) return null;
  const blocking = ((result && result.rules) || []).filter((r) => r.status === STATUS.BLOCK);
  const never = [];
  if (blocking.some((r) => r.code === CODE.POLICY_INVALID)) {
    never.push('a stored policy value is not valid, and a Jira admin must correct it on the ShipFence policy page first');
  }
  if (blocking.some((r) => r.code === CODE.SOURCE_UNAVAILABLE)) {
    never.push('a source could not be read, and an override never covers what could not be checked');
  }
  if (never.length > 0) return never.join('; ');
  if (blocking.length === 0) return 'nothing to override: the gate is not blocked';
  if (!result.policy || result.policy.allowOverrides !== true) return 'overrides are disabled by policy';
  if (result.override) return 'an override already covers the current failures';
  return 'the gate cannot be overridden right now';
}

// ---------------------------------------------------------------------------
// Aggregate
// ---------------------------------------------------------------------------
export function scoreFor(results) {
  const penalty = results.reduce((sum, r) => sum + (PENALTY[r.status] ?? 0), 0);
  return Math.max(0, Math.min(100, 100 - penalty));
}

/**
 * Evaluate a release gate.
 *
 * @param {object} input
 * @param {string} input.target      override target, e.g. "SHIP-12" or "release:SHIP:v2.4.0"
 * @param {string} [input.serviceName]
 * @param {string} [input.releaseTag]  release in scope, if any (fix version name)
 * @param {string} [input.gatedIssueKey] the issue being gated, if the gate is for one issue
 * @param {object} [input.policy]    stored policy (normalised here)
 * @param {Date|string|number} input.now
 * @param {Array}  [input.issues]    [{key, summary, priority, labels, fixVersions, statusCategory, url}]
 * @param {Array}  [input.incidents] [{key, summary, severity|priority|labels, services, statusCategory, url}]
 * @param {Array}  [input.docs]      [{id, title, lastUpdated, url}]
 * @param {Array}  [input.overrides] [{id, target, approver, reason, createdAt, expiresAt, covers}]
 * @param {object} [input.sources]   {jira|incidents|confluence|release: {ok, error}}
 */
export function evaluateGate(input) {
  const { target, serviceName = null, releaseTag = null, gatedIssueKey = null, now, issues, incidents, docs, overrides, sources = {} } = input || {};
  if (Number.isNaN(toTime(now))) throw new TypeError('evaluateGate: `now` must be a valid date');
  const { policy, invalid, blocking } = normalizePolicy(input && input.policy);

  const ruleResults = [
    evaluateBlockers(issues, policy, sources),
    evaluateIncidents(incidents, policy, serviceName, sources),
    evaluateRunbook(docs, policy, now, sources),
    evaluateFreeze(policy, now, blocking.includes('freezeWindows')),
    evaluateReleaseScope(issues, policy, releaseTag, sources, blocking.includes('maxUnfinishedIssues'), typeof gatedIssueKey === 'string' && gatedIssueKey !== '' ? gatedIssueKey : null),
  ];

  const score = scoreFor(ruleResults);
  const blocked = ruleResults.some((r) => r.status === STATUS.BLOCK);
  const warned = ruleResults.some((r) => r.status === STATUS.WARN);
  const rawVerdict = blocked ? STATUS.BLOCK : warned ? STATUS.WARN : STATUS.PASS;

  // Override check. An override only applies to a blocked gate, and only to the failures it
  // was approved for. A raw WARN stays WARN: nothing needs excusing.
  const onFile = policy.allowOverrides ? (overrides || []).filter((o) => isOverrideValid(o, target, now)) : [];
  const active = blocked ? findActiveOverride(onFile, target, now, ruleResults) : null;
  const overridden = Boolean(active);
  const blockingResults = ruleResults.filter((r) => r.status === STATUS.BLOCK);
  // True only when an override could be recorded right now: the gate is blocked, nothing
  // already excuses it, policy allows overrides and every blocking reason is coverable.
  const canOverride = blocked && !overridden && policy.allowOverrides && !blockingResults.some(neverCoverable);

  let overrideMessage;
  if (overridden) {
    overrideMessage = `Audited override by ${active.approver} until ${new Date(toTime(active.expiresAt)).toISOString()}: ${active.reason}`;
  } else if (!policy.allowOverrides) {
    overrideMessage = 'Overrides disabled by policy.';
  } else if (blocked && ruleResults.some((r) => r.status === STATUS.BLOCK && r.code === CODE.SOURCE_UNAVAILABLE)) {
    overrideMessage = 'A source could not be read. Overrides never cover that.';
  } else if (blockingResults.some((r) => r.code === CODE.POLICY_INVALID)) {
    overrideMessage = 'A stored policy value is not valid. Overrides never cover that.';
  } else if (onFile.length > 0 && blocked) {
    overrideMessage = 'An override is on file but does not cover the current failures. A new override is needed.';
  } else if (onFile.length > 0) {
    overrideMessage = 'Valid override on file, not needed.';
  } else {
    overrideMessage = 'No active override.';
  }
  const overrideResult = { rule: RULES.OVERRIDE_CHECK, status: STATUS.PASS, code: CODE.OK, message: overrideMessage, evidence: [] };

  const rules = [...ruleResults, overrideResult];
  const failedRules = ruleResults
    .filter((r) => r.status === STATUS.BLOCK)
    .map((r) => ({ rule: r.rule, message: r.message }));
  const warnings = ruleResults
    .filter((r) => r.status === STATUS.WARN)
    .map((r) => ({ rule: r.rule, message: r.message }));
  // Keys in `blocking` are not listed here: no default is used for them, their rule blocks.
  const defaulted = invalid.filter((key) => !blocking.includes(key));
  if (defaulted.length > 0) {
    warnings.push({ rule: 'POLICY_CONFIG', message: `Invalid policy values ignored (defaults used): ${defaulted.join(', ')}.` });
  }

  const seen = new Set();
  const evidenceLinks = [];
  for (const r of ruleResults) {
    for (const e of r.evidence) {
      if (e.url && !seen.has(e.url)) {
        seen.add(e.url);
        evidenceLinks.push({ rule: r.rule, label: e.label, url: e.url });
      }
    }
  }

  const verdict = overridden ? STATUS.PASS : rawVerdict;
  return {
    verdict,
    verdictLabel: overridden ? 'PASS (OVERRIDDEN)' : verdict,
    rawVerdict,
    score,
    failedRules,
    warnings,
    evidenceLinks,
    rules,
    canOverride,
    override: overridden
      ? {
          id: active.id,
          approver: active.approver,
          recordedBy: active.recordedBy ?? null,
          reason: active.reason,
          createdAt: new Date(toTime(active.createdAt)).toISOString(),
          expiresAt: new Date(toTime(active.expiresAt)).toISOString(),
        }
      : null,
    target,
    serviceName,
    policy,
    evaluatedAt: new Date(toTime(now)).toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Override requests
// ---------------------------------------------------------------------------
/** Validate an override request and build the record to store. Throws on bad input. */
export function buildOverride({ target, approver, reason, expiresHours, now, id, covers }, policyInput) {
  const { policy } = normalizePolicy(policyInput);
  const errors = [];
  if (!policy.allowOverrides) errors.push('overrides are disabled by policy');
  if (typeof target !== 'string' || target.trim() === '') errors.push('target is required');
  if (typeof approver !== 'string' || approver.trim().length < 2) errors.push('approver is required');
  if (typeof reason !== 'string' || reason.trim().length < 10) errors.push('reason must be at least 10 characters');
  const hours = typeof expiresHours === 'string' && expiresHours.trim() !== '' ? Number(expiresHours) : expiresHours;
  if (!Number.isInteger(hours) || hours < 1 || hours > policy.maxOverrideHours) {
    errors.push(`expiresHours must be a whole number from 1 to ${policy.maxOverrideHours}`);
  }
  const t = toTime(now);
  if (Number.isNaN(t)) errors.push('now must be a valid date');
  if (!Array.isArray(covers) || covers.length === 0) {
    errors.push('nothing to override: the gate is not blocked, or it is blocked only for a reason an override never covers');
  }
  if (errors.length) {
    const err = new Error(`Invalid override: ${errors.join('; ')}.`);
    err.code = 'INVALID_OVERRIDE';
    err.details = errors;
    throw err;
  }
  return {
    id: String(id),
    target: target.trim(),
    approver: approver.trim().slice(0, 128),
    reason: reason.trim().slice(0, 1000),
    createdAt: new Date(t).toISOString(),
    expiresAt: new Date(t + hours * 60 * 60 * 1000).toISOString(),
    covers: covers.map((c) => ({ rule: String(c.rule), code: String(c.code), ids: [...(c.ids || [])].map(String).sort() })),
  };
}

/** Drop expired overrides so storage does not grow without bound. */
export function pruneOverrides(overrides, now) {
  const t = toTime(now);
  return (overrides || []).filter((o) => toTime(o.expiresAt) > t);
}

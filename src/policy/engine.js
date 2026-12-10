// ShipFence deterministic policy engine.
//
// Pure functions only: no Forge imports, no network, no Date.now(). The caller passes the
// clock (`now`) and normalised evidence, so the same inputs always give the same verdict.
// No LLM is involved in pass/warn/block.

import { normalizePolicy } from './defaults.js';

export const RULES = Object.freeze({
  NO_OPEN_BLOCKERS: 'NO_OPEN_BLOCKERS',
  NO_ACTIVE_INCIDENTS: 'NO_ACTIVE_INCIDENTS',
  RUNBOOK_FRESHNESS: 'RUNBOOK_FRESHNESS',
  OVERRIDE_CHECK: 'OVERRIDE_CHECK',
});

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
});

// Score penalties per rule outcome. Fixed table so the score is reproducible.
export const PENALTY = Object.freeze({ BLOCK: 40, WARN: 15, PASS: 0 });

const DAY_MS = 24 * 60 * 60 * 1000;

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
  };
}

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
  const evidence = open.map((i) => ({ id: String(i.key), safeLabel: String(i.key), label: `${i.key}: ${i.summary ?? ''}`.trim(), url: i.url ?? null }));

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
  const ev = (list) => list.map((i) => ({ id: String(i.key), safeLabel: `${i.key} [${i.severity}]`, label: `${i.key} [${i.severity}]: ${i.summary ?? ''}`.trim(), url: i.url ?? null }));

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
  const evidence = [{ id: String(freshest.id ?? freshest.title), safeLabel: `Runbook page (${age})`, label: `${freshest.title} (${age})`, url: freshest.url ?? null }];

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
// Rule 4: OVERRIDE_CHECK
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
 */
export function coverageFor(ruleResults) {
  return (ruleResults || [])
    .filter((r) => r.status === STATUS.BLOCK && r.code !== CODE.SOURCE_UNAVAILABLE)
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
    if (r.code === CODE.SOURCE_UNAVAILABLE) return false;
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
 * @param {object} [input.policy]    stored policy (normalised here)
 * @param {Date|string|number} input.now
 * @param {Array}  [input.issues]    [{key, summary, priority, labels, statusCategory, url}]
 * @param {Array}  [input.incidents] [{key, summary, severity|priority|labels, services, statusCategory, url}]
 * @param {Array}  [input.docs]      [{id, title, lastUpdated, url}]
 * @param {Array}  [input.overrides] [{id, target, approver, reason, createdAt, expiresAt, covers}]
 * @param {object} [input.sources]   {jira|incidents|confluence: {ok, error}}
 */
export function evaluateGate(input) {
  const { target, serviceName = null, now, issues, incidents, docs, overrides, sources = {} } = input || {};
  if (Number.isNaN(toTime(now))) throw new TypeError('evaluateGate: `now` must be a valid date');
  const { policy, invalid } = normalizePolicy(input && input.policy);

  const ruleResults = [
    evaluateBlockers(issues, policy, sources),
    evaluateIncidents(incidents, policy, serviceName, sources),
    evaluateRunbook(docs, policy, now, sources),
  ];

  const score = scoreFor(ruleResults);
  const blocked = ruleResults.some((r) => r.status === STATUS.BLOCK);
  const warned = ruleResults.some((r) => r.status === STATUS.WARN);
  const rawVerdict = blocked ? STATUS.BLOCK : warned ? STATUS.WARN : STATUS.PASS;

  // Rule 4. An override only applies to a blocked gate, and only to the failures it was
  // approved for. A raw WARN stays WARN: nothing needs excusing.
  const onFile = policy.allowOverrides ? (overrides || []).filter((o) => isOverrideValid(o, target, now)) : [];
  const active = blocked ? findActiveOverride(onFile, target, now, ruleResults) : null;
  const overridden = Boolean(active);

  let overrideMessage;
  if (overridden) {
    overrideMessage = `Audited override by ${active.approver} until ${new Date(toTime(active.expiresAt)).toISOString()}: ${active.reason}`;
  } else if (!policy.allowOverrides) {
    overrideMessage = 'Overrides disabled by policy.';
  } else if (blocked && ruleResults.some((r) => r.status === STATUS.BLOCK && r.code === CODE.SOURCE_UNAVAILABLE)) {
    overrideMessage = 'A source could not be read. Overrides never cover that.';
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
  if (invalid.length > 0) {
    warnings.push({ rule: 'POLICY_CONFIG', message: `Invalid policy values ignored (defaults used): ${invalid.join(', ')}.` });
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
    override: overridden
      ? {
          id: active.id,
          approver: active.approver,
          recordedBy: active.recordedBy ?? null,
          reason: active.reason,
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
    errors.push('nothing to override: the gate is not blocked, or it is blocked only because a source could not be read');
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

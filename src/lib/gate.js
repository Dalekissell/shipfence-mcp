// Shared gate runner used by the Jira panel resolver and the MCP actions.

import { randomUUID } from 'node:crypto';
import { evaluateGate, buildOverride, coverageFor } from '../policy/engine.js';
import { normalizePolicy } from '../policy/defaults.js';
import { parseGateInput, gateTarget } from '../policy/inputs.js';
import { overrideAuditAdf } from '../policy/audit.js';
import { loadStoredPolicy, loadOverrides, saveOverride } from './store.js';
import { issueContext, jiraBaseUrl, fetchBlockers, fetchIncidents, fetchRunbooks, postIssueComment } from './sources.js';

export class ForbiddenError extends Error {
  constructor(message) {
    super(message);
    this.code = 'FORBIDDEN';
  }
}

export async function runGate(rawInput, { requester, now = new Date() }) {
  let scope = parseGateInput(rawInput);
  if (scope.issueKey && (!scope.releaseTag || !scope.serviceName)) {
    // Gate an issue against its own release and service unless the caller said otherwise.
    const ctx = await issueContext(requester, scope.issueKey);
    // A label or version with unusual characters is skipped rather than breaking the gate.
    for (const field of ['releaseTag', 'serviceName']) {
      if (scope[field] || !ctx[field]) continue;
      try {
        scope = parseGateInput({ ...scope, [field]: ctx[field] });
      } catch {
        /* keep scope without this field */
      }
    }
  }
  const target = gateTarget(scope);
  const storedPolicy = await loadStoredPolicy();
  const { policy } = normalizePolicy(storedPolicy);

  const baseUrl = await jiraBaseUrl(requester);
  const [blockers, incidents, runbooks, overrides] = await Promise.all([
    fetchBlockers(requester, scope, baseUrl),
    fetchIncidents(requester, policy, baseUrl),
    fetchRunbooks(requester, scope),
    loadOverrides(target, now),
  ]);

  const result = evaluateGate({
    target,
    serviceName: scope.serviceName,
    policy: storedPolicy,
    now,
    issues: blockers.items,
    incidents: incidents.items,
    docs: runbooks.items,
    overrides,
    sources: {
      jira: { ok: blockers.ok, error: blockers.error },
      incidents: { ok: incidents.ok, error: incidents.error },
      confluence: { ok: runbooks.ok, error: runbooks.error },
    },
  });

  if (incidents.note) result.warnings.push({ rule: 'COVERAGE', message: incidents.note });
  return { ...result, scope };
}

/**
 * Record an audited override on an issue.
 *
 * `canEdit(issueKey)` is required: both entry points must prove the person has Edit Issues
 * on the issue. The override is bound to the failures blocking the gate right now, so it
 * cannot be recorded on a gate that is not blocked and never excuses a later, new failure.
 *
 * The Jira comment is posted before the record is stored. If storing fails, the gate stays
 * closed (fail safe) rather than an override existing with no audit trail.
 */
export async function recordOverride(rawInput, { requester, canEdit, now = new Date(), recordedBy = null }) {
  const scope = parseGateInput({ issueKey: rawInput.issueKey });
  if (!scope.issueKey) throw new ForbiddenError('Overrides are recorded on a Jira issue. Give an issue key.');
  if (typeof canEdit !== 'function' || !(await canEdit(scope.issueKey))) {
    throw new ForbiddenError(`You need the Edit Issues permission on ${scope.issueKey} to record an override.`);
  }
  const gate = await runGate({ issueKey: scope.issueKey }, { requester, now });
  const override = buildOverride(
    {
      target: scope.issueKey,
      approver: rawInput.approver,
      reason: rawInput.reason,
      expiresHours: rawInput.expiresHours,
      now,
      id: randomUUID(),
      covers: coverageFor(gate.rules),
    },
    gate.policy,
  );
  await postIssueComment(requester, scope.issueKey, overrideAuditAdf(override, { recordedBy, gate }));
  await saveOverride({ ...override, recordedBy });
  return override;
}

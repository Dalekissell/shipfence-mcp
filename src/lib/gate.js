// Shared gate runner used by the Jira panel resolver and the MCP actions.

import { randomUUID } from 'node:crypto';
import { evaluateGate, buildOverride } from '../policy/engine.js';
import { normalizePolicy } from '../policy/defaults.js';
import { parseGateInput, gateTarget, InputError } from '../policy/inputs.js';
import { overrideAuditAdf } from '../policy/audit.js';
import { loadStoredPolicy, loadOverrides, saveOverride } from './store.js';
import { issueContext, jiraBaseUrl, fetchBlockers, fetchIncidents, fetchRunbooks, issueExists, postIssueComment } from './sources.js';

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

  if (blockers.truncated) result.warnings.push({ rule: 'COVERAGE', message: 'Blocker search capped at 100 open issues; narrow with releaseTag.' });
  if (incidents.truncated) result.warnings.push({ rule: 'COVERAGE', message: 'Incident search capped at 100; set incidentProjectKeys in policy.' });
  return { ...result, scope };
}

/**
 * Record an audited override. The Jira comment is posted first: if storing then fails,
 * the gate stays closed (fail safe) rather than an override existing with no audit trail.
 */
export async function recordOverride(rawInput, { requester, now = new Date(), recordedBy = null }) {
  const scope = parseGateInput({ issueKey: rawInput.issueKey });
  const storedPolicy = await loadStoredPolicy();
  const override = buildOverride(
    {
      target: scope.issueKey,
      approver: rawInput.approver,
      reason: rawInput.reason,
      expiresHours: rawInput.expiresHours,
      now,
      id: randomUUID(),
    },
    storedPolicy,
  );
  if (!(await issueExists(requester, scope.issueKey))) {
    throw new InputError(`Issue ${scope.issueKey} was not found or is not visible.`);
  }
  let gate = null;
  try {
    gate = await runGate({ issueKey: scope.issueKey, serviceName: rawInput.serviceName }, { requester, now });
  } catch {
    gate = null; // the audit comment is still written without the snapshot
  }
  await postIssueComment(requester, scope.issueKey, overrideAuditAdf(override, { recordedBy, gate }));
  await saveOverride({ ...override, recordedBy });
  return override;
}

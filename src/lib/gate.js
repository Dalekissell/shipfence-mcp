// Shared gate runner used by the Jira panel resolver and the MCP actions.
//
// `reader` is always api.asApp(): the verdict must be complete and the same for every
// caller, so it never depends on what one person can see. What each caller is then shown
// is limited separately (policy/redact.js). `writer` posts the audit comment.

import { randomUUID } from 'node:crypto';
import { evaluateGate, buildOverride, coverageFor, overrideRefusal, releaseName } from '../policy/engine.js';
import { normalizePolicy } from '../policy/defaults.js';
import { parseGateInput, gateTarget } from '../policy/inputs.js';
import { overrideAuditAdf } from '../policy/audit.js';
import { loadPolicyLayers, loadOverrides, saveOverride } from './store.js';
import { issueContext, jiraBaseUrl, fetchBlockers, fetchIncidents, fetchRunbooks, postIssueComment } from './sources.js';

export class ForbiddenError extends Error {
  constructor(message) {
    super(message);
    this.code = 'FORBIDDEN';
  }
}

/**
 * Work out what is being gated. For an issue, the release and service come from the issue
 * and nowhere else: its first fix version, and its first `service:<name>` label or else its
 * first component. A caller cannot pass a release or service for an issue, because any such
 * value could only narrow the check and hide a blocker or an incident. Caller-supplied
 * release and service apply to project-level gates only.
 *
 * `scope` is what goes into the searches. `release` is what the release scope rule counts
 * against: normally the same fix version. When the issue's fix version name has characters
 * the gate will not put in a query, the search is not narrowed by it, and the rule still
 * counts against that name, compared in code. If nothing usable is left of the name, the
 * rule is told the release could not be read, so it can never pass as "no release".
 */
async function resolveScope(rawInput, reader) {
  const asked = parseGateInput(rawInput);
  if (!asked.issueKey) return { scope: asked, notes: [], release: { name: asked.releaseTag, unreadable: false } };

  const notes = [];
  const ctx = await issueContext(reader, asked.issueKey); // throws if the issue cannot be read
  let scope = { ...asked, releaseTag: null, serviceName: null };
  const release = { name: null, unreadable: false };
  // True when the issue's own value was taken into the scope the searches use.
  const narrowBy = (field) => {
    const narrowed = parseGateInput({ ...scope, [field]: ctx[field] }); // throws on characters kept out of queries
    if (!narrowed[field]) return false;
    scope = narrowed;
    return true;
  };
  for (const field of ['releaseTag', 'serviceName']) {
    // A fix version with an empty name is still a fix version; an empty service is no service.
    const present = field === 'releaseTag' ? typeof ctx[field] === 'string' : Boolean(ctx[field]);
    if (present) {
      let used = false;
      let rejected = false;
      try {
        used = narrowBy(field);
      } catch {
        rejected = true;
      }
      if (rejected || (field === 'releaseTag' && !used)) {
        // The issue's value has characters the gate will not put in a query: check wider instead.
        notes.push({ rule: 'SCOPE', message: `The issue's ${field} could not be used, so the check was not narrowed by it.` });
      }
      if (field === 'releaseTag' && !used) {
        release.name = releaseName(ctx.releaseTag) || null;
        release.unreadable = release.name === null;
      }
    }
    if (asked[field] && asked[field] !== scope[field]) {
      notes.push({ rule: 'SCOPE', message: `${field} "${asked[field]}" was ignored: for an issue, the gate uses the issue's own value.` });
    }
  }
  if (scope.releaseTag) release.name = scope.releaseTag;
  return { scope, notes, release };
}

/**
 * `excludeIssueKey` leaves one issue out of the blocker and incident lists. Only the workflow
 * validator sets it, to ask "may this issue move?": an issue must not block its own
 * transition, or an open blocker could never be closed. The panel and the MCP tools never
 * set it, so every surface that reports on a release counts every open item.
 */
export async function runGate(rawInput, { reader, now = new Date(), excludeIssueKey = null }) {
  const { scope, notes, release } = await resolveScope(rawInput, reader);
  const target = gateTarget(scope);
  const { raw: storedPolicy, variableUnreadable, storageUnreadable } = await loadPolicyLayers();
  const blockUntil = 'Change freezes and the unfinished-work limit block';
  if (variableUnreadable) {
    notes.push({
      rule: 'POLICY_CONFIG',
      message: `The SHIPFENCE_POLICY variable could not be read: it is not a JSON object. Nothing in it is applied. ${blockUntil} unless a saved policy sets them.`,
    });
  }
  if (storageUnreadable) {
    notes.push({
      rule: 'POLICY_CONFIG',
      message: `The stored policy could not be read: the storage record is damaged. Nothing in it is applied. ${blockUntil} until a Jira admin repairs it on the ShipFence policy page.`,
    });
  }
  const { policy } = normalizePolicy(storedPolicy);

  const baseUrl = await jiraBaseUrl(reader);
  const [blockers, incidents, runbooks, overrides] = await Promise.all([
    fetchBlockers(reader, scope, baseUrl),
    policy.checkIncidents ? fetchIncidents(reader, policy, baseUrl) : { ok: true, items: [] },
    fetchRunbooks(reader, scope),
    loadOverrides(target, now),
  ]);

  const notSelf = (items) => (excludeIssueKey ? items.filter((i) => i.key !== excludeIssueKey) : items);
  const result = evaluateGate({
    target,
    serviceName: scope.serviceName,
    releaseTag: release.name,
    gatedIssueKey: scope.issueKey,
    policy: storedPolicy,
    now,
    issues: notSelf(blockers.items),
    incidents: notSelf(incidents.items),
    docs: runbooks.items,
    overrides,
    sources: {
      jira: { ok: blockers.ok, error: blockers.error },
      incidents: { ok: incidents.ok, error: incidents.error, notApplicable: incidents.notApplicable === true },
      confluence: { ok: runbooks.ok, error: runbooks.error },
      release: release.unreadable ? { ok: false, error: 'the fix version name has no usable characters' } : { ok: true },
    },
  });

  result.warnings.push(...notes);
  return { ...result, scope };
}

/**
 * Record an audited override on an issue.
 *
 * `canEdit(issueKey)` is required: each entry point must prove the person may do this.
 * The override is bound to the failures blocking the gate right now, as read from the
 * issue's own scope, so it cannot be recorded on a gate that is not blocked and never
 * excuses a later, new failure. It is refused whenever the gate result says `canOverride`
 * is false, before anything is posted or stored.
 *
 * The Jira comment is posted before the record is stored. If storing fails, the gate stays
 * closed (fail safe) rather than an override existing with no audit trail.
 */
export async function recordOverride(rawInput, { reader, writer, canEdit, now = new Date(), recordedBy = null }) {
  const { issueKey } = parseGateInput({ issueKey: rawInput.issueKey });
  if (typeof canEdit !== 'function' || (await canEdit(issueKey)) !== true) {
    throw new ForbiddenError(`You do not have permission to record an override on ${issueKey}.`);
  }
  const gate = await runGate({ issueKey }, { reader, now });
  // The engine's `canOverride` is the one decision. Without this check, an override recorded
  // while a policy value is invalid or a source is unreadable would be stored, blocked for
  // now, and would start excusing the other failures once that was repaired.
  const refusal = overrideRefusal(gate);
  if (refusal) {
    const err = new Error(`Invalid override: ${refusal}.`);
    err.code = 'INVALID_OVERRIDE';
    err.details = [refusal];
    throw err;
  }
  const override = buildOverride(
    {
      target: issueKey,
      approver: rawInput.approver,
      reason: rawInput.reason,
      expiresHours: rawInput.expiresHours,
      now,
      id: randomUUID(),
      covers: coverageFor(gate.rules),
    },
    gate.policy,
  );
  await postIssueComment(writer, issueKey, overrideAuditAdf(override, { recordedBy, gate }));
  await saveOverride({ ...override, recordedBy });
  return override;
}

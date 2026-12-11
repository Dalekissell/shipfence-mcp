// Rovo MCP action handlers (exposed by the `rovo:mcp` module `janus-mcp`).
//
// All product calls use api.asApp(). The verdict must be complete and identical for every
// caller, and must not depend on a per-user grant when an external MCP client such as
// Claude Code calls these tools remotely.
//
// The app can see more than the caller, so each handler checks the caller itself:
//  - The caller is identified only from the platform's invocation context, never from the
//    payload. An unidentified caller is refused.
//  - evaluate: the caller must have Browse Projects on the gated issue or project. Issue
//    summaries are returned only for issues the caller can browse (policy/redact.js).
//  - override: the tool the gated agent could reach is held to a higher bar than the Jira
//    panel. The caller must have Administer Projects, and policy can turn it off.

import api from '@forge/api';
import { normalizePolicy } from '../policy/defaults.js';
import { ENGINE_VERSION } from '../policy/engine.js';
import { parseGateInput } from '../policy/inputs.js';
import { redactForCaller, evidenceIssueKeys } from '../policy/redact.js';
import { runGate, recordOverride } from '../lib/gate.js';
import { loadStoredPolicy, loadPolicyHistory } from '../lib/store.js';
import { accountHasPermission, viewerHasPermission, viewerCanBrowseProject } from '../lib/sources.js';

const KNOWN_CODES = new Set(['INVALID_INPUT', 'INVALID_OVERRIDE', 'FORBIDDEN']);
const MAX_VISIBILITY_CHECKS = 10;
// The Rovo agent and external MCP clients call the same action handlers, and the invocation
// carries nothing that reliably tells them apart, so both are recorded as `mcp`.
const VIA = 'mcp';

// Forge passes the invoking user in the second argument (the Rovo action page: "The context
// contains the user's accountId"; the principal form is on the function-arguments page).
// Payload fields are caller input and are never trusted for identity.
const callerAccountId = (context) => {
  const id = context?.principal?.accountId ?? context?.accountId;
  return typeof id === 'string' && id.trim() !== '' ? id : null;
};

// An agent that cannot read a verdict must treat the gate as closed, so errors carry BLOCK.
const fail = (e, withVerdict = true) => ({
  error: KNOWN_CODES.has(e.code) ? e.code : 'GATE_ERROR',
  message: KNOWN_CODES.has(e.code) ? e.message : 'Janus could not complete the request.',
  ...(withVerdict ? { verdict: 'BLOCK' } : {}),
});

const forbidden = (message, withVerdict = true) => ({ error: 'FORBIDDEN', message, ...(withVerdict ? { verdict: 'BLOCK' } : {}) });

// Asked as the calling user (mypermissions), which needs no admin right for the app. Only
// a yes counts; any error or a no falls through to the lookup below.
const callerHolds = async (permission, where) => {
  const user = api.asUser();
  if (where.issueKey) return viewerHasPermission(user, permission, where.issueKey);
  return permission === 'BROWSE_PROJECTS' && (await viewerCanBrowseProject(user, where.projectKey));
};

// Throws when neither check can answer.
const holds = async (reader, accountId, permission, where) => {
  try {
    if ((await callerHolds(permission, where)) === true) return true;
  } catch {
    // no user context here, or Jira could not answer: use the lookup
  }
  return (await accountHasPermission(reader, accountId, permission, where)) === true;
};

const can = async (reader, accountId, permission, where) => {
  try {
    return await holds(reader, accountId, permission, where);
  } catch {
    return false; // could not check: not allowed
  }
};

export async function evaluateReleaseGate(payload = {}, context) {
  try {
    const { projectKey, issueKey } = parseGateInput(payload);
    const accountId = callerAccountId(context);
    if (!accountId) return forbidden('Janus needs an identified Atlassian user.');

    const reader = api.asApp();
    const where = issueKey ? { issueKey } : { projectKey };
    if (!(await can(reader, accountId, 'BROWSE_PROJECTS', where))) {
      return forbidden(`Your access to ${issueKey || projectKey} could not be confirmed.`);
    }

    const result = await runGate(payload, { reader, via: VIA });
    const keys = evidenceIssueKeys(result).slice(0, MAX_VISIBILITY_CHECKS);
    const seen = await Promise.all(keys.map((k) => can(reader, accountId, 'BROWSE_PROJECTS', { issueKey: k })));
    const r = redactForCaller(result, {
      visibleIds: new Set(keys.filter((_, i) => seen[i])),
      targetVisible: Boolean(issueKey), // the caller's access to the gated issue was confirmed above
    });

    return {
      verdict: r.verdict,
      verdictLabel: r.verdictLabel,
      rawVerdict: r.rawVerdict,
      score: r.score,
      failedRules: r.failedRules,
      warnings: r.warnings,
      evidenceLinks: r.evidenceLinks,
      override: r.override,
      rules: r.rules.map(({ rule, status, code, message }) => ({ rule, status, code, message })),
      target: r.target,
      scope: r.scope,
      evaluatedAt: r.evaluatedAt,
      evidenceRedacted: r.evidenceRedacted,
      // The receipt is the fingerprint of the stored run with this state, or null when the
      // run could not be recorded (a HISTORY warning says so). `stateSince` is when that
      // state was first recorded. `policyHash` identifies the policy the verdict used.
      receipt: r.receipt,
      stateSince: r.stateSince,
      policyHash: r.policyHash,
    };
  } catch (e) {
    if (!KNOWN_CODES.has(e.code)) console.error('evaluate-release-gate failed', e.name);
    return fail(e);
  }
}

// The policy is not secret: it says how the gate decides, and every caller is entitled to
// know why a release blocks. Only the change history (who changed it) is admin-only.
export async function getPolicyRules() {
  try {
    const { policy, invalid, blocking } = normalizePolicy(await loadStoredPolicy());
    const lastChange = (await loadPolicyHistory())[0];
    return {
      policy,
      invalidStoredKeys: invalid,
      // Invalid stored keys with no safe default: their rule blocks until an admin fixes them.
      blockingStoredKeys: blocking,
      policyLastChangedAt: lastChange ? lastChange.at : null,
      engine: 'deterministic',
      version: ENGINE_VERSION,
    };
  } catch (e) {
    console.error('get-policy-rules failed', e.name);
    return { error: 'GATE_ERROR', message: 'Could not read policy.' };
  }
}

export async function recordGateOverride(payload = {}, context) {
  try {
    const accountId = callerAccountId(context);
    if (!accountId) return forbidden('Overrides need an identified Atlassian user.', false);

    const { policy } = normalizePolicy(await loadStoredPolicy());
    if (!policy.allowMcpOverrides) {
      return forbidden('Overrides through MCP are turned off by policy. Use the Janus panel on the Jira issue.', false);
    }

    const reader = api.asApp();
    const o = await recordOverride(payload, {
      reader,
      writer: reader,
      recordedBy: accountId,
      via: VIA,
      canEdit: (issueKey) => holds(reader, accountId, 'ADMINISTER_PROJECTS', { issueKey }),
    });
    return {
      recorded: true,
      overrideId: o.id,
      issueKey: o.target,
      approver: o.approver,
      recordedBy: accountId,
      expiresAt: o.expiresAt,
      covers: o.covers,
      message: `Override recorded on ${o.target} until ${o.expiresAt}. An audit comment was posted. It covers only the current failures.`,
    };
  } catch (e) {
    if (!KNOWN_CODES.has(e.code)) console.error('record-gate-override failed', e.name);
    return fail(e, false);
  }
}

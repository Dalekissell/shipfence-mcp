// Rovo MCP action handlers (exposed by the `rovo:mcp` module `shipfence-mcp`).
//
// All product calls use api.asApp(): external MCP clients such as Claude Code call these
// remotely and have no per-user consent entry, so asUser() would fail for them.
//
// The app can see more than the caller, so each handler checks the caller itself:
//  - evaluate: a known caller must have Browse Projects on the gated project; evidence text
//    is redacted unless that is verified (see policy/redact.js).
//  - override: the caller must be known and have Edit Issues on the issue.

import api from '@forge/api';
import { normalizePolicy } from '../policy/defaults.js';
import { parseGateInput } from '../policy/inputs.js';
import { redactForCaller } from '../policy/redact.js';
import { runGate, recordOverride } from '../lib/gate.js';
import { loadStoredPolicy } from '../lib/store.js';
import { accountHasPermission } from '../lib/sources.js';

const KNOWN_CODES = new Set(['INVALID_INPUT', 'INVALID_OVERRIDE', 'FORBIDDEN']);

const callerAccountId = (payload, context) =>
  context?.principal?.accountId || payload?.context?.accountId || payload?.context?.principal?.accountId || null;

// An agent that cannot read a verdict must treat the gate as closed, so errors carry BLOCK.
const fail = (e, withVerdict = true) => ({
  error: KNOWN_CODES.has(e.code) ? e.code : 'GATE_ERROR',
  message: KNOWN_CODES.has(e.code) ? e.message : 'ShipFence could not complete the request.',
  ...(withVerdict ? { verdict: 'BLOCK' } : {}),
});

export async function evaluateReleaseGate(payload = {}, context) {
  try {
    const { projectKey } = parseGateInput(payload);
    const requester = api.asApp();
    const accountId = callerAccountId(payload, context);

    let verified = false;
    if (accountId) {
      let allowed = null;
      try {
        allowed = await accountHasPermission(requester, accountId, 'BROWSE_PROJECTS', { projectKey });
      } catch {
        allowed = null; // could not check: continue with redacted evidence
      }
      if (allowed === false) {
        return { error: 'FORBIDDEN', message: `You do not have access to project ${projectKey}.`, verdict: 'BLOCK' };
      }
      verified = allowed === true;
    }

    const r = redactForCaller(await runGate(payload, { requester }), { projectKey, verified });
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
      evaluatedAt: r.evaluatedAt,
      evidenceRedacted: r.evidenceRedacted,
    };
  } catch (e) {
    if (!KNOWN_CODES.has(e.code)) console.error('evaluate-release-gate failed', e.name);
    return fail(e);
  }
}

export async function getPolicyRules() {
  try {
    const { policy, invalid } = normalizePolicy(await loadStoredPolicy());
    return { policy, invalidStoredKeys: invalid, engine: 'deterministic', version: 1 };
  } catch (e) {
    console.error('get-policy-rules failed', e.name);
    return { error: 'GATE_ERROR', message: 'Could not read policy.' };
  }
}

export async function recordGateOverride(payload = {}, context) {
  try {
    const accountId = callerAccountId(payload, context);
    if (!accountId) {
      return { error: 'FORBIDDEN', message: 'Overrides need an identified Atlassian user.' };
    }
    const requester = api.asApp();
    const o = await recordOverride(payload, {
      requester,
      recordedBy: accountId,
      canEdit: (issueKey) => accountHasPermission(requester, accountId, 'EDIT_ISSUES', { issueKey }),
    });
    return {
      recorded: true,
      overrideId: o.id,
      issueKey: o.target,
      approver: o.approver,
      expiresAt: o.expiresAt,
      covers: o.covers,
      message: `Override recorded on ${o.target} until ${o.expiresAt}. An audit comment was posted. It covers only the current failures.`,
    };
  } catch (e) {
    if (!KNOWN_CODES.has(e.code)) console.error('record-gate-override failed', e.name);
    return fail(e, false);
  }
}

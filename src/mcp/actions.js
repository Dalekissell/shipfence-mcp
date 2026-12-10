// Rovo MCP action handlers (exposed by the `rovo:mcp` module `shipfence-mcp`).
//
// All product calls use api.asApp(): external MCP clients such as Claude Code call these
// remotely and have no per-user consent entry, so asUser() would fail for them.
// Overrides are a write, so they additionally check that the calling Atlassian account
// can edit the issue before anything is recorded.

import api from '@forge/api';
import { normalizePolicy } from '../policy/defaults.js';
import { runGate, recordOverride } from '../lib/gate.js';
import { loadStoredPolicy } from '../lib/store.js';
import { userCanEditIssue } from '../lib/sources.js';
import { parseGateInput } from '../policy/inputs.js';

const callerAccountId = (payload, context) =>
  context?.principal?.accountId || payload?.context?.accountId || payload?.context?.principal?.accountId || null;

const fail = (e) => ({
  error: e.code === 'INVALID_INPUT' || e.code === 'INVALID_OVERRIDE' ? e.code : 'GATE_ERROR',
  message: e.code ? e.message : 'ShipFence could not complete the request.',
  verdict: 'BLOCK', // an agent that cannot read a verdict must treat the gate as closed
});

export async function evaluateReleaseGate(payload = {}) {
  try {
    const r = await runGate(payload, { requester: api.asApp() });
    return {
      verdict: r.verdict,
      verdictLabel: r.verdictLabel,
      rawVerdict: r.rawVerdict,
      score: r.score,
      failedRules: r.failedRules,
      warnings: r.warnings,
      evidenceLinks: r.evidenceLinks,
      override: r.override,
      rules: r.rules.map(({ rule, status, message }) => ({ rule, status, message })),
      target: r.target,
      evaluatedAt: r.evaluatedAt,
    };
  } catch (e) {
    if (!e.code) console.error('evaluate-release-gate failed', e.name);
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
    const { issueKey } = parseGateInput({ issueKey: payload.issueKey });
    const requester = api.asApp();
    if (!(await userCanEditIssue(requester, accountId, issueKey))) {
      return { error: 'FORBIDDEN', message: `You need edit permission on ${issueKey} to record an override.` };
    }
    const o = await recordOverride(payload, { requester, recordedBy: accountId });
    return {
      recorded: true,
      overrideId: o.id,
      issueKey: o.target,
      approver: o.approver,
      expiresAt: o.expiresAt,
      message: `Override recorded on ${o.target} until ${o.expiresAt}. An audit comment was posted.`,
    };
  } catch (e) {
    if (!e.code) console.error('record-gate-override failed', e.name);
    const out = fail(e);
    delete out.verdict;
    return out;
  }
}

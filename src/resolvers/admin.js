// Resolver for the Jira admin page where the site's policy is edited.
//
// A Jira admin page is only listed for administrators, but a resolver can be invoked
// directly, so every definition checks Administer Jira itself, as the viewer.

import Resolver from '@forge/resolver';
import api from '@forge/api';
import { DEFAULT_POLICY, normalizePolicy } from '../policy/defaults.js';
import { parsePolicyForm } from '../policy/admin.js';
import { healthRows, healthSummary } from '../policy/health.js';
import { loadStoredPolicy, loadPolicyHistory, savePolicy, saveFreezeWindows, resetPolicy, probeStorage } from '../lib/store.js';
import { safePolicyHash } from '../lib/history.js';
import { viewerIsJiraAdmin, probeJiraSearch, probeRunbooks, probeIncidents, probePermissionLookup } from '../lib/sources.js';

const resolver = new Resolver();
const KNOWN_CODES = new Set(['INVALID_POLICY', 'FORBIDDEN']);

const adminOnly = (fn) => async (req) => {
  try {
    if ((await viewerIsJiraAdmin(api.asUser())) !== true) {
      const err = new Error('Only Jira administrators can view or change the ShipFence policy.');
      err.code = 'FORBIDDEN';
      throw err;
    }
    return { ok: true, data: await fn(req) };
  } catch (e) {
    const known = KNOWN_CODES.has(e.code);
    if (!known) console.error('admin resolver failed', e.name);
    return {
      ok: false,
      code: known ? e.code : 'ERROR',
      error: known ? e.message : 'ShipFence could not complete the request. Try again.',
      invalid: e.invalid || [],
    };
  }
};

const state = async () => {
  // `blocking` is the part of `invalid` with no safe default: those rules block every gate
  // until an admin saves a valid value.
  const { policy, invalid, blocking } = normalizePolicy(await loadStoredPolicy());
  // `policyHash` is the fingerprint every verdict made with this policy carries.
  return { policy, invalid, blocking, defaults: DEFAULT_POLICY, policyHash: safePolicyHash(policy), history: await loadPolicyHistory() };
};

resolver.define('getPolicy', adminOnly(state));

resolver.define(
  'savePolicy',
  adminOnly(async ({ payload, context }) => {
    // The form sends every setting on the Policy tab, so nothing there is left implicit.
    // Change freeze windows are not part of this save: the store keeps the stored windows
    // and ignores any the payload carries, so a page loaded earlier cannot delete a window.
    await savePolicy(parsePolicyForm(payload?.policy), { by: context?.accountId || null });
    return state();
  }),
);

// One change freeze window is added, edited or deleted per call, from its own tab. The
// change is applied to the windows as stored at that moment. Ids are made on the server.
// `clear-invalid` is the one other operation: the explicit repair for stored windows that
// cannot be read, accepted only then.
resolver.define(
  'saveFreezeWindows',
  adminOnly(async ({ payload, context }) => {
    await saveFreezeWindows(payload?.operation, { by: context?.accountId || null });
    return state();
  }),
);

resolver.define(
  'resetPolicy',
  adminOnly(async ({ context }) => {
    await resetPolicy({ by: context?.accountId || null });
    return state();
  }),
);

// The stored policy as the gate would load it. A failed read is reported, and the built-in
// defaults stand in so the other rows can still quote a limit.
async function probePolicy() {
  try {
    const { policy, invalid, blocking } = normalizePolicy(await loadStoredPolicy());
    return { ok: true, policy, invalid, blocking, policyHash: safePolicyHash(policy) };
  } catch {
    return { ok: false, policy: normalizePolicy({}).policy };
  }
}

// A probe never throws. If one does, its row fails: it is never left out or counted as passed.
const settled = (probe) =>
  Promise.resolve()
    .then(probe)
    .catch(() => null);

// The setup check. It reads as the app, as the gate does, so each row says what a gate run
// would meet. One probe asks as the viewer: which project the admin can browse, to test the
// permission lookup with the admin's own account. That account id comes from the Forge
// context, never from the payload. Rows carry a status, HTTP status codes and fixed wording:
// no response body, issue, page title or account id (policy/health.js).
resolver.define(
  'healthCheck',
  adminOnly(async ({ context }) => {
    const app = api.asApp();
    const viewer = api.asUser();
    const now = new Date();
    const { policy, ...policyProbe } = await probePolicy();
    const [jiraSearch, runbooks, incidents, permissionLookup, storage] = await Promise.all([
      settled(() => probeJiraSearch(app)),
      settled(() => probeRunbooks(app)),
      settled(() => (policy.checkIncidents ? probeIncidents(app, policy) : null)),
      settled(() => probePermissionLookup(app, viewer, context?.accountId)),
      settled(() => probeStorage()),
    ]);
    const rows = healthRows({ jiraSearch, runbooks, incidents, permissionLookup, storage, policy: policyProbe }, { policy, now });
    return { checkedAt: now.toISOString(), rows, summary: healthSummary(rows, { policy }) };
  }),
);

export const handler = resolver.getDefinitions();

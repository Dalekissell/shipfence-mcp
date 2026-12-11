// Resolver for the Jira admin page where the site's policy is edited.
//
// A Jira admin page is only listed for administrators, but a resolver can be invoked
// directly, so every definition checks Administer Jira itself, as the viewer.

import Resolver from '@forge/resolver';
import api from '@forge/api';
import { DEFAULT_POLICY, normalizePolicy } from '../policy/defaults.js';
import { parsePolicyForm } from '../policy/admin.js';
import { loadStoredPolicy, loadPolicyHistory, savePolicy, saveFreezeWindows, resetPolicy } from '../lib/store.js';
import { safePolicyHash } from '../lib/history.js';
import { viewerIsJiraAdmin } from '../lib/sources.js';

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

export const handler = resolver.getDefinitions();

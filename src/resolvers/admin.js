// Resolver for the Jira admin page where the site's policy is edited.
//
// A Jira admin page is only listed for administrators, but a resolver can be invoked
// directly, so every definition checks Administer Jira itself, as the viewer.

import Resolver from '@forge/resolver';
import api from '@forge/api';
import { DEFAULT_POLICY, normalizePolicy } from '../policy/defaults.js';
import { parsePolicyForm } from '../policy/admin.js';
import { loadStoredPolicy, loadPolicyHistory, savePolicy, resetPolicy } from '../lib/store.js';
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
    return { ok: false, error: known ? e.message : 'ShipFence could not complete the request. Try again.', invalid: e.invalid || [] };
  }
};

const state = async () => {
  const { policy, invalid } = normalizePolicy(await loadStoredPolicy());
  return { policy, invalid, defaults: DEFAULT_POLICY, history: await loadPolicyHistory() };
};

resolver.define('getPolicy', adminOnly(state));

resolver.define(
  'savePolicy',
  adminOnly(async ({ payload, context }) => {
    // The form sends every setting, so a save is a full replacement and nothing is left implicit.
    await savePolicy(parsePolicyForm(payload?.policy), { by: context?.accountId || null });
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

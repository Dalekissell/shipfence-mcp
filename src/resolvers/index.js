// Resolver for the Jira issue panel. Runs as the viewing user (asUser), so the panel only
// shows evidence the viewer can see and overrides are written with their permissions.

import Resolver from '@forge/resolver';
import api from '@forge/api';
import { runGate, recordOverride } from '../lib/gate.js';

const resolver = new Resolver();

const issueKeyFrom = (context) => context?.extension?.issue?.key;

const safe = (fn) => async (req) => {
  try {
    return { ok: true, data: await fn(req) };
  } catch (e) {
    if (!e.code) console.error('panel resolver failed', e.name);
    return { ok: false, error: e.code ? e.message : 'ShipFence could not run the gate. Try again.' };
  }
};

// Release tag and service are read from the issue itself inside runGate.
resolver.define(
  'evaluate',
  safe(async ({ context }) => runGate({ issueKey: issueKeyFrom(context) }, { requester: api.asUser() })),
);

resolver.define(
  'override',
  safe(async ({ payload, context }) =>
    recordOverride(
      {
        issueKey: issueKeyFrom(context),
        approver: payload?.approver,
        reason: payload?.reason,
        expiresHours: payload?.expiresHours,
      },
      { requester: api.asUser(), recordedBy: context?.accountId || null },
    ),
  ),
);

export const handler = resolver.getDefinitions();

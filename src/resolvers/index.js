// Resolver for the Jira issue panel.
//
// The verdict is read as the app, so it is complete and the same for every viewer. What
// the viewer is shown is checked as the viewer (asUser): issue summaries appear only for
// issues that person can see. Overrides are checked and commented as the viewer.

import Resolver from '@forge/resolver';
import api from '@forge/api';
import { runGate, recordOverride } from '../lib/gate.js';
import { redactForCaller, evidenceIssueKeys } from '../policy/redact.js';
import { viewerHasPermission, viewerVisibleKeys } from '../lib/sources.js';

const resolver = new Resolver();
const KNOWN_CODES = new Set(['INVALID_INPUT', 'INVALID_OVERRIDE', 'FORBIDDEN']);

// The issue key and the account come from the Forge context, never from the browser payload.
const issueKeyFrom = (context) => context?.extension?.issue?.key;

const safe = (fn) => async (req) => {
  try {
    return { ok: true, data: await fn(req) };
  } catch (e) {
    const known = KNOWN_CODES.has(e.code);
    if (!known) console.error('panel resolver failed', e.name);
    return { ok: false, error: known ? e.message : 'ShipFence could not run the gate. Try again.' };
  }
};

// Release tag and service are read from the issue itself inside runGate.
resolver.define(
  'evaluate',
  safe(async ({ context }) => {
    const issueKey = issueKeyFrom(context);
    const result = await runGate({ issueKey }, { reader: api.asApp() });
    const visible = await viewerVisibleKeys(api.asUser(), [issueKey, ...evidenceIssueKeys(result)]);
    return redactForCaller(result, { visibleIds: visible, targetVisible: visible.has(issueKey) });
  }),
);

resolver.define(
  'override',
  safe(async ({ payload, context }) => {
    const viewer = api.asUser();
    const o = await recordOverride(
      {
        issueKey: issueKeyFrom(context),
        approver: payload?.approver,
        reason: payload?.reason,
        expiresHours: payload?.expiresHours,
      },
      {
        reader: api.asApp(),
        writer: viewer,
        recordedBy: context?.accountId || null,
        canEdit: (issueKey) => viewerHasPermission(viewer, 'EDIT_ISSUES', issueKey),
      },
    );
    return { id: o.id, expiresAt: o.expiresAt };
  }),
);

export const handler = resolver.getDefinitions();

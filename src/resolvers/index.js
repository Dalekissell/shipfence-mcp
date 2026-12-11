// Resolver for the Jira issue panel.
//
// The verdict is read as the app, so it is complete and the same for every viewer. What
// the viewer is shown is checked as the viewer (asUser): issue summaries appear only for
// issues that person can see. Overrides are checked and commented as the viewer.

import Resolver from '@forge/resolver';
import api from '@forge/api';
import { runGate, recordOverride, ForbiddenError } from '../lib/gate.js';
import { loadHistory } from '../lib/history.js';
import { parseGateInput } from '../policy/inputs.js';
import { redactForCaller, evidenceIssueKeys } from '../policy/redact.js';
import { viewerHasPermission, viewerVisibleKeys, viewerSeesIssue } from '../lib/sources.js';

const resolver = new Resolver();
const KNOWN_CODES = new Set(['INVALID_INPUT', 'INVALID_OVERRIDE', 'FORBIDDEN']);
const VIA = 'panel';

// The issue key and the account come from the Forge context, never from the browser payload.
const issueKeyFrom = (context) => context?.extension?.issue?.key;

const safe = (fn, failed = 'ShipFence could not run the gate. Try again.') => async (req) => {
  try {
    return { ok: true, data: await fn(req) };
  } catch (e) {
    const known = KNOWN_CODES.has(e.code);
    if (!known) console.error('panel resolver failed', e.name);
    return { ok: false, code: known ? e.code : 'ERROR', error: known ? e.message : failed };
  }
};

// Whether this viewer could record an override right now: the engine says one can be
// recorded, and the viewer holds Edit Issues, asked as the viewer. Jira is asked only when
// the engine's answer is yes. A check that fails is a no; the override resolver checks again.
async function viewerCanOverride(result, issueKey) {
  if (result.canOverride !== true) return false;
  try {
    return (await viewerHasPermission(api.asUser(), 'EDIT_ISSUES', issueKey)) === true;
  } catch {
    return false;
  }
}

// Release tag and service are read from the issue itself inside runGate.
resolver.define(
  'evaluate',
  safe(async ({ context }) => {
    const issueKey = issueKeyFrom(context);
    const result = await runGate({ issueKey }, { reader: api.asApp(), via: VIA });
    const visible = await viewerVisibleKeys(api.asUser(), [issueKey, ...evidenceIssueKeys(result)]);
    const shown = redactForCaller(result, { visibleIds: visible, targetVisible: visible.has(issueKey) });
    return { ...shown, viewer: { canOverride: await viewerCanOverride(result, issueKey) } };
  }),
);

// The gate's state changes for this issue: times, verdicts, scores, rule statuses, evidence
// ids and receipts. No summaries, titles, names or reasons are stored, so none are returned.
// Evidence is returned as ids (issue keys, page ids, window ids), as every verdict returns
// them, and never as text.
//
// The viewer must be able to see the issue, asked as the viewer, before anything is read.
// "Jira says no" is FORBIDDEN. "Jira did not answer" is a failure to load: nothing is
// returned either way, and the screen can say which it was.
resolver.define(
  'history',
  safe(async ({ context }) => {
    const { issueKey } = parseGateInput({ issueKey: issueKeyFrom(context) });
    if ((await viewerSeesIssue(api.asUser(), issueKey)) !== true) {
      throw new ForbiddenError('ShipFence shows gate history to people who can see this issue.');
    }
    return loadHistory(issueKey);
  }, 'History could not be loaded. Try again.'),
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
        via: VIA,
        canEdit: (issueKey) => viewerHasPermission(viewer, 'EDIT_ISSUES', issueKey),
      },
    );
    return { id: o.id, expiresAt: o.expiresAt };
  }),
);

export const handler = resolver.getDefinitions();

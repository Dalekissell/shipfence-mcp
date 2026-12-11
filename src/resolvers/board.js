// Resolver for the release board (Jira project page).
//
// The project comes from the Forge context and nowhere else. A project key in the browser
// payload is not read: the payload is caller input, and the gates are read as the app, which
// can see projects the viewer cannot.
//
// Before anything is read as the app, the viewer must hold Browse Projects on that project,
// asked as the viewer. If Jira cannot confirm it, the answer is no.
//
// The gates are read as the app, so each row is the verdict every other surface gives. What
// is returned is counts, keys and rule messages only (policy/board.js): no issue summary and
// no page title, so no per-issue visibility check is needed.

import Resolver from '@forge/resolver';
import api from '@forge/api';
import { runGatesForReleases } from '../lib/gate.js';
import { viewerCanBrowseProject } from '../lib/sources.js';
import { isProjectKey } from '../policy/inputs.js';
import { boardResponse } from '../policy/board.js';

const resolver = new Resolver();
const KNOWN_CODES = new Set(['NO_PROJECT', 'FORBIDDEN', 'VERSIONS_UNAVAILABLE']);
const VIA = 'board';

const refuse = (code, message) => {
  const err = new Error(message);
  err.code = code;
  return err;
};

const safe = (fn) => async (req) => {
  try {
    return { ok: true, data: await fn(req) };
  } catch (e) {
    const known = KNOWN_CODES.has(e.code);
    if (!known) console.error('board resolver failed', e.name);
    return { ok: false, code: known ? e.code : 'ERROR', error: known ? e.message : 'ShipFence could not load the release gates. Try again.' };
  }
};

resolver.define(
  'listGates',
  safe(async ({ context }) => {
    const projectKey = context?.extension?.project?.key;
    if (!isProjectKey(projectKey)) throw refuse('NO_PROJECT', 'ShipFence could not identify the project from this page.');

    let allowed = false;
    try {
      allowed = (await viewerCanBrowseProject(api.asUser(), projectKey)) === true;
    } catch {
      allowed = false; // could not check: not allowed
    }
    if (!allowed) throw refuse('FORBIDDEN', `You need Browse projects permission in ${projectKey} to see its release gates.`);

    return boardResponse(await runGatesForReleases(projectKey, { reader: api.asApp(), via: VIA }));
  }),
);

export const handler = resolver.getDefinitions();

// Resolver for the release board (Jira project page).
//
// The project comes from the Forge context and nowhere else. A project key in the browser
// payload is not read: the payload is caller input, and the gates are read as the app, which
// can see projects the viewer cannot.
//
// Before anything is read as the app, the viewer must hold Browse Projects on that project,
// asked as the viewer. If Jira cannot confirm it, the answer is no. If Jira does not answer
// inside the board's time budget, the board is not shown and the page says it timed out.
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
const KNOWN_CODES = new Set(['NO_PROJECT', 'FORBIDDEN', 'VERSIONS_UNAVAILABLE', 'BOARD_TIMEOUT']);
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

    // The viewer's permission is asked inside the board's own time budget, as its first step,
    // and the gates are read as the app only after it says yes. No budget is passed here: the
    // board's own limit is the only one, and it is kept under Forge's limit for a resolver.
    const canBrowse = (key) => viewerCanBrowseProject(api.asUser(), key);
    return boardResponse(await runGatesForReleases(projectKey, { reader: api.asApp(), via: VIA, canBrowse }));
  }),
);

export const handler = resolver.getDefinitions();

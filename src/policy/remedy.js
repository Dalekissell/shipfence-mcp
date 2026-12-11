// Fixed wording for people and agents about why a gate refused. Pure: no Forge imports.
// Messages carry rule names, counts and item keys only, never issue summaries or page titles,
// because they are shown to whoever attempts a transition.

export const TRANSITION_MESSAGE_LIMIT = 400;

const RULE_NAMES = {
  NO_OPEN_BLOCKERS: 'No open blockers',
  NO_ACTIVE_INCIDENTS: 'No active incidents',
  RUNBOOK_FRESHNESS: 'Rollback runbook fresh',
};

const NEXT_STEP = 'Open the ShipFence release gate panel on this issue for the evidence.';
const MAX_KEYS = 5;

const clip = (text) => (text.length <= TRANSITION_MESSAGE_LIMIT ? text : `${text.slice(0, TRANSITION_MESSAGE_LIMIT - 3).trimEnd()}...`);

/** Message for a transition refused because the gate is BLOCK. */
export function blockedTransitionMessage(result) {
  const blocking = (result?.rules || []).filter((r) => r.status === 'BLOCK');
  const reasons = blocking.map((r) => {
    const keys = (r.evidence || []).map((e) => e.safeLabel).filter((k) => typeof k === 'string' && k !== '');
    const shown = keys.slice(0, MAX_KEYS).join(', ');
    const more = keys.length > MAX_KEYS ? ` and ${keys.length - MAX_KEYS} more` : '';
    const list = shown ? ` (${shown}${more})` : '';
    return `${RULE_NAMES[r.rule] || r.rule}: ${r.message}${list}`;
  });
  const score = Number.isFinite(result?.score) ? ` (score ${result.score}/100)` : '';
  const why = reasons.length ? ` ${reasons.join(' ')}` : '';
  return clip(`ShipFence: BLOCKED${score}.${why} ${NEXT_STEP}`);
}

const REFUSALS = {
  NO_ISSUE: 'ShipFence could not tell which issue is being moved, so the transition is refused.',
  TIMEOUT: 'ShipFence could not finish the release gate in time, so the transition is refused. Try again in a moment.',
  ERROR: 'ShipFence could not run the release gate, so the transition is refused. Try again, or ask a Jira admin to check the app.',
};

/** Message for a transition refused because the gate could not be run at all (fail closed). */
export function refusedTransitionMessage(reason) {
  return REFUSALS[reason] || REFUSALS.ERROR;
}

// Fixed wording for people and agents about why a gate refused. Pure: no Forge imports.
// Messages carry rule names, counts and item keys only, never issue summaries or page titles,
// because they are shown to whoever attempts a transition. A change freeze message names the
// window: that name is policy, which every caller may read, not product data.

export const TRANSITION_MESSAGE_LIMIT = 400;

const RULE_NAMES = {
  NO_OPEN_BLOCKERS: 'No open blockers',
  NO_ACTIVE_INCIDENTS: 'No active incidents',
  RUNBOOK_FRESHNESS: 'Rollback runbook fresh',
  CHANGE_FREEZE: 'No change freeze',
  RELEASE_SCOPE_COMPLETE: 'Release scope complete',
};

const NEXT_STEP = 'Open the ShipFence panel on this issue for the evidence.';
const MAX_KEYS = 3;

const ruleName = (rule) => (Object.hasOwn(RULE_NAMES, rule) ? RULE_NAMES[rule] : String(rule));

function reasonFor(r) {
  const keys = (r.evidence || []).map((e) => e?.safeLabel).filter((k) => typeof k === 'string' && k !== '');
  const shown = keys.slice(0, MAX_KEYS).join(', ');
  const more = keys.length > MAX_KEYS ? ` and ${keys.length - MAX_KEYS} more` : '';
  return `${ruleName(r.rule)}: ${r.message}${shown ? ` (${shown}${more})` : ''}`;
}

/**
 * Message for a transition refused because the gate is BLOCK.
 * The first and last sentences are always kept. Reasons are added whole while they fit, so a
 * long list never cuts a key in half or drops the pointer to the panel.
 */
export function blockedTransitionMessage(result) {
  const score = Number.isFinite(result?.score) ? ` (score ${result.score}/100)` : '';
  const head = `ShipFence: BLOCKED${score}.`;
  const reasons = (result?.rules || []).filter((r) => r?.status === 'BLOCK').map(reasonFor);

  const parts = [head];
  let used = head.length + 1 + NEXT_STEP.length;
  for (let i = 0; i < reasons.length; i += 1) {
    const left = reasons.length - i;
    const tail = left > 1 ? ` And ${left - 1} more failing rule(s).` : '';
    if (used + 1 + reasons[i].length + tail.length > TRANSITION_MESSAGE_LIMIT) {
      const note = `And ${left} more failing rule(s).`;
      if (used + 1 + note.length <= TRANSITION_MESSAGE_LIMIT) parts.push(note);
      break;
    }
    parts.push(reasons[i]);
    used += 1 + reasons[i].length;
  }
  parts.push(NEXT_STEP);
  return parts.join(' ');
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

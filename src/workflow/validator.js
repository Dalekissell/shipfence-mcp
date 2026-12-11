// Jira workflow validator: refuses a transition while the release gate for the issue is BLOCK.
//
// WARN, PASS and an audited override let the transition through, so the override in the
// issue panel is the documented way past a block. The gate is read as the app, exactly as
// the panel and the MCP tools read it, so the answer does not depend on who is transitioning.
//
// The issue being moved is left out of its own gate: an issue never blocks its own
// transition, so an open blocker can still be closed. Every other open item still counts.
//
// Fail closed: a missing issue key, a gate error or a slow gate all refuse the transition.
// The handler never throws. Nothing in the argument other than the issue key is used:
// `user`, `configuration` and `modifiedFields` are caller-side input.

import api from '@forge/api';
import { runGate } from '../lib/gate.js';
import { ISSUE_KEY } from '../policy/inputs.js';
import { blockedTransitionMessage, refusedTransitionMessage } from '../policy/remedy.js';

export const GATE_BUDGET_MS = 15000;

const refuse = (reason) => ({ result: false, errorMessage: refusedTransitionMessage(reason) });

class BudgetExceeded extends Error {}

function withBudget(promise, ms) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new BudgetExceeded()), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

// A validator run leaves the moved issue out, so it is not written to the gate history
// (see runGate). `via` is passed all the same, so the caller is always named.
const defaultRun = (issueKey) => runGate({ issueKey }, { reader: api.asApp(), excludeIssueKey: issueKey, via: 'validator' });

export function makeValidator({ run = defaultRun, budgetMs = GATE_BUDGET_MS } = {}) {
  return async function validate(args) {
    try {
      const issueKey = args?.issue?.key;
      if (typeof issueKey !== 'string' || !ISSUE_KEY.test(issueKey)) return refuse('NO_ISSUE');

      const gate = await withBudget(Promise.resolve().then(() => run(issueKey)), budgetMs);
      if (gate?.verdict === 'PASS' || gate?.verdict === 'WARN') return { result: true };
      if (gate?.verdict === 'BLOCK') return { result: false, errorMessage: blockedTransitionMessage(gate) };
      return refuse('ERROR'); // an answer that is not a verdict is not a pass
    } catch (e) {
      return refuse(e instanceof BudgetExceeded ? 'TIMEOUT' : 'ERROR');
    }
  };
}

export const validate = makeValidator();

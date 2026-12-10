// Policy editing helpers for the Jira admin page. Pure: no Forge imports.

import { DEFAULT_POLICY, normalizePolicy } from './defaults.js';

export const LIST_KEYS = Object.freeze(['blockerPriorities', 'blockerLabels', 'incidentProjectKeys', 'incidentIssueTypes']);
export const HISTORY_LIMIT = 20;

export class PolicyError extends Error {
  constructor(message, invalid = []) {
    super(message);
    this.code = 'INVALID_POLICY';
    this.invalid = invalid;
  }
}

const toList = (v) =>
  (Array.isArray(v) ? v : String(v ?? '').split(','))
    .map((s) => String(s).trim())
    .filter((s) => s !== '');

/**
 * Turn the admin form's values into a policy candidate. Text fields arrive as strings:
 * whole numbers become numbers, comma-separated text becomes a list. Anything that does not
 * parse is passed through unchanged so that validation rejects it by name.
 */
export function parsePolicyForm(form) {
  const src = form && typeof form === 'object' && !Array.isArray(form) ? form : {};
  const out = {};
  for (const key of Object.keys(DEFAULT_POLICY)) {
    if (!(key in src)) continue;
    const value = src[key];
    if (LIST_KEYS.includes(key)) {
      out[key] = key === 'incidentProjectKeys' ? toList(value).map((s) => s.toUpperCase()) : toList(value);
    } else if (typeof DEFAULT_POLICY[key] === 'number') {
      out[key] = typeof value === 'string' && /^\d{1,6}$/.test(value.trim()) ? Number(value.trim()) : value;
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Validate a full replacement policy. Unlike reading (where a bad stored value falls back
 * to the default and is flagged), saving is strict: one invalid value rejects the save.
 */
export function validatePolicy(candidate) {
  const { policy, invalid } = normalizePolicy(candidate);
  if (invalid.length > 0) throw new PolicyError(`These settings are not valid: ${invalid.join(', ')}.`, invalid);
  return policy;
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** What changed between two complete policies: [{ key, from, to }], in key order. */
export function diffPolicy(before, after) {
  return Object.keys(DEFAULT_POLICY)
    .filter((key) => !same(before[key], after[key]))
    .map((key) => ({ key, from: before[key], to: after[key] }));
}

/** Newest first, capped. Entries: { at, by, action, changes }. */
export function appendHistory(history, entry, limit = HISTORY_LIMIT) {
  const list = Array.isArray(history) ? history : [];
  return [entry, ...list].slice(0, limit);
}

// Policy editing helpers for the Jira admin page. Pure: no Forge imports.

import { DEFAULT_POLICY, normalizePolicy } from './defaults.js';

export const LIST_KEYS = Object.freeze(['blockerPriorities', 'blockerLabels', 'incidentProjectKeys', 'incidentIssueTypes']);
// A whole number, or empty for "no limit set" (stored as null).
export const OPTIONAL_NUMBER_KEYS = Object.freeze(['maxUnfinishedIssues']);
export const HISTORY_SHOWN = 20;

export class PolicyError extends Error {
  constructor(message, invalid = []) {
    super(message);
    this.code = 'INVALID_POLICY';
    this.invalid = invalid;
  }
}

// Text becomes a list. A list is kept only if every item is text; anything else is passed
// through untouched so that validation rejects it instead of coercing it.
const toList = (v) => {
  if (typeof v === 'string') return v.split(',').map((s) => s.trim()).filter((s) => s !== '');
  if (Array.isArray(v) && v.every((s) => typeof s === 'string')) return v.map((s) => s.trim()).filter((s) => s !== '');
  return v;
};

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const toNumber = (value) => (typeof value === 'string' && /^\d{1,6}$/.test(value.trim()) ? Number(value.trim()) : value);
const trimText = (v) => (typeof v === 'string' ? v.trim() : v);

/**
 * Freeze windows arrive as a list of `{ id, name, from, to }`. Text is trimmed and nothing
 * else is touched: an unknown field or a wrong type stays in place so validation rejects it.
 */
export function parseFreezeWindows(value) {
  if (!Array.isArray(value)) return value;
  return value.map((w) => (isPlainObject(w) ? Object.fromEntries(Object.entries(w).map(([k, v]) => [k, trimText(v)])) : w));
}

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
    if (key === 'freezeWindows') {
      // A form with no windows may send empty text, as it does for an empty list of names.
      out[key] = typeof value === 'string' && value.trim() === '' ? [] : parseFreezeWindows(value);
    } else if (OPTIONAL_NUMBER_KEYS.includes(key)) {
      out[key] = value === null || (typeof value === 'string' && value.trim() === '') ? null : toNumber(value);
    } else if (LIST_KEYS.includes(key)) {
      const list = toList(value);
      const allText = Array.isArray(list) && list.every((s) => typeof s === 'string');
      out[key] = key === 'incidentProjectKeys' && allText ? list.map((s) => s.toUpperCase()) : list;
    } else if (typeof DEFAULT_POLICY[key] === 'number') {
      out[key] = toNumber(value);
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

/**
 * Freeze windows are compared by id, so the history says which window was added, removed
 * or changed instead of printing two whole lists.
 */
function diffFreezeWindows(before, after) {
  const key = 'freezeWindows';
  const was = new Map((before || []).map((w) => [w.id, w]));
  const now = new Map((after || []).map((w) => [w.id, w]));
  const changes = [];
  for (const [id, w] of now) {
    if (!was.has(id)) changes.push({ key, change: 'added', window: w });
    else if (!same(was.get(id), w)) changes.push({ key, change: 'changed', from: was.get(id), to: w });
  }
  for (const [id, w] of was) if (!now.has(id)) changes.push({ key, change: 'removed', window: w });
  return changes;
}

/**
 * What changed between two complete policies, in key order: `{ key, from, to }` for a plain
 * setting, and one `{ key, change, ... }` entry per freeze window added, changed or removed.
 */
export function diffPolicy(before, after) {
  return Object.keys(DEFAULT_POLICY).flatMap((key) => {
    if (same(before[key], after[key])) return [];
    if (key === 'freezeWindows') return diffFreezeWindows(before[key], after[key]);
    return [{ key, from: before[key], to: after[key] }];
  });
}

const SLUG_LENGTH = 20;

/**
 * Id for a new freeze window: a readable part from the name, then the creation time, so
 * an id is never reused. Overrides are bound to window ids, and a window deleted and made
 * again under the same name must not inherit an override recorded for the old one.
 */
export function newWindowId(name, now, taken = []) {
  const slug = String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, SLUG_LENGTH).replace(/-+$/, '');
  const base = `${slug || 'window'}-${new Date(now).getTime().toString(36)}`;
  let id = base;
  for (let n = 2; taken.includes(id); n += 1) id = `${base}-${n}`;
  return id;
}

/**
 * Storage key for one history entry. Each change is its own key, so two admins saving at
 * once both leave a record and old entries are never pushed out. The time is stored
 * inverted, so that the newest entry sorts first.
 */
export function historyKey(prefix, at, id) {
  const inverted = String(9999999999999 - new Date(at).getTime()).padStart(13, '0');
  return `${prefix}${inverted}:${id}`;
}

/** Newest first, whatever order storage returned them in. */
export function sortHistory(entries) {
  return [...(entries || [])].sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

/**
 * Give each new window (one with no id yet) an id. Anything that is not a list of objects
 * is returned untouched, for validation to reject.
 */
export function withWindowIds(windows, now) {
  if (!Array.isArray(windows)) return windows;
  const taken = windows.filter(isPlainObject).map((w) => w.id).filter((id) => typeof id === 'string' && id !== '');
  return windows.map((w) => {
    if (!isPlainObject(w) || (w.id !== undefined && w.id !== '')) return w;
    const id = newWindowId(w.name, now, taken);
    taken.push(id);
    return { ...w, id };
  });
}

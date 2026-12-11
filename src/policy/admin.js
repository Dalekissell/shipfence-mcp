// Policy editing helpers for the Jira admin page. Pure: no Forge imports.

import { DEFAULT_POLICY, normalizePolicy, utcInstant } from './defaults.js';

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
 * or changed instead of printing two whole lists. An edit gives the window a new id;
 * `replaced` ({ from, to }, both ids) ties the two together so it reads as one change.
 */
function diffFreezeWindows(before, after, replaced = null) {
  const key = 'freezeWindows';
  const was = new Map((before || []).map((w) => [w.id, w]));
  const now = new Map((after || []).map((w) => [w.id, w]));
  const edited = replaced && was.has(replaced.from) && now.has(replaced.to) && !now.has(replaced.from) && !was.has(replaced.to) ? replaced : null;
  const changes = [];
  for (const [id, w] of now) {
    if (edited && edited.to === id) changes.push({ key, change: 'changed', from: was.get(edited.from), to: w });
    else if (!was.has(id)) changes.push({ key, change: 'added', window: w });
    else if (!same(was.get(id), w)) changes.push({ key, change: 'changed', from: was.get(id), to: w });
  }
  for (const [id, w] of was) if (!now.has(id) && !(edited && edited.from === id)) changes.push({ key, change: 'removed', window: w });
  return changes;
}

/**
 * A short, safe description of a stored value that was not valid: its type and, for a list,
 * its length. The value itself never goes into the history.
 */
export function describeInvalid(value) {
  if (value === null || value === undefined) return 'empty';
  if (Array.isArray(value)) return `a list of ${value.length} item(s)`;
  if (typeof value === 'string') return 'text';
  if (typeof value === 'number') return 'a number';
  if (typeof value === 'boolean') return 'true or false';
  return 'an object';
}

/**
 * What changed between two complete policies, in key order: `{ key, from, to }` for a plain
 * setting, and one `{ key, change, ... }` entry per freeze window added, changed or removed.
 *
 * `invalid` names keys whose stored value (in `raw`) was not valid and is replaced by this
 * change. Each gets `{ key, change: 'invalid-replaced', was, to }`, where `was` describes
 * the old value without repeating it. That entry is written even when the fallback the
 * gate was using equals the new value, because replacing an invalid value changes what the
 * gate does: for the fail-closed keys, it stops blocking.
 */
export function diffPolicy(before, after, { invalid = [], raw = {}, replaced = null } = {}) {
  return Object.keys(DEFAULT_POLICY).flatMap((key) => {
    if (invalid.includes(key)) return [{ key, change: 'invalid-replaced', was: describeInvalid(raw?.[key]), to: after[key] }];
    if (same(before[key], after[key])) return [];
    if (key === 'freezeWindows') return diffFreezeWindows(before[key], after[key], replaced);
    return [{ key, from: before[key], to: after[key] }];
  });
}

const SLUG_LENGTH = 12;

// FNV-1a, 32 bits, in base 36. Not a secret and not for security: it only makes the id of a
// window depend on what the window says.
function shortHash(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

const instantText = (value) => {
  const t = utcInstant(value);
  return Number.isNaN(t) ? String(value) : String(t);
};

/**
 * Id for a new or edited freeze window. It is always made here, on the server, from three
 * parts: a readable part from the name, the time it was made, and a short hash of the name
 * and both times. Overrides are bound to window ids, so:
 *  - a window deleted and made again gets a new id (the time part), and
 *  - a window with a different name or different times never shares an id with another
 *    one, even one made in the same millisecond (the hash part).
 * An override recorded for one window therefore never covers a different one.
 */
export function newWindowId(window, now, taken = []) {
  const { name, from, to } = isPlainObject(window) ? window : {};
  const slug = String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, SLUG_LENGTH).replace(/-+$/, '');
  const made = new Date(now).getTime().toString(36);
  const base = `${slug || 'window'}-${made}-${shortHash(`${name}\n${instantText(from)}\n${instantText(to)}`)}`;
  let id = base;
  for (let n = 2; taken.includes(id); n += 1) id = `${base}-${n}`;
  return id;
}

/**
 * `{ op: 'clear-invalid' }`: the explicit repair for stored freeze windows that are not
 * valid. Whether it is allowed is decided where the stored value is known (lib/store.js).
 */
export const isClearInvalid = (operation) => isPlainObject(operation) && operation.op === 'clear-invalid';

const WINDOW_FIELDS = Object.freeze(['name', 'from', 'to']);
export const WINDOW_OPERATIONS = Object.freeze(['add', 'edit', 'delete']);
const windowError = (message) => new PolicyError(message, ['freezeWindows']);
const windowGone = () => windowError('That freeze window is no longer in the stored policy. Reload the page and try again.');

/**
 * Apply one freeze window change to the windows as stored: `{ op: 'add', window }`,
 * `{ op: 'edit', id, window }` or `{ op: 'delete', id }`, where `window` is exactly
 * `{ name, from, to }`. Returns the new list and, for an edit, `replaced: { from, to }`
 * (the old and new ids). Throws PolicyError for anything else.
 *
 * An id from the client only ever says which stored window to edit or delete. A new or
 * edited window gets a new id made here, so an override that covered the old window does
 * not carry over to a window with another name or other times. A window sent with an id of
 * its own is refused, not quietly given a different one.
 *
 * The result still goes through validatePolicy before it is saved.
 */
export function applyWindowOperation(stored, operation, now) {
  const list = Array.isArray(stored) ? stored : [];
  if (!isPlainObject(operation) || !WINDOW_OPERATIONS.includes(operation.op)) {
    throw windowError('Send one freeze window change: add, edit or delete.');
  }
  const indexOf = (id) => (typeof id === 'string' && id !== '' ? list.findIndex((w) => w.id === id) : -1);

  if (operation.op === 'delete') {
    const at = indexOf(operation.id);
    if (at < 0) throw windowGone();
    return { windows: list.filter((_, i) => i !== at), replaced: null };
  }

  const sent = operation.window;
  if (!isPlainObject(sent) || Object.keys(sent).length !== WINDOW_FIELDS.length || !WINDOW_FIELDS.every((k) => Object.hasOwn(sent, k))) {
    throw windowError('A freeze window needs a name, a start and an end, and nothing else.');
  }
  const fields = { name: trimText(sent.name), from: trimText(sent.from), to: trimText(sent.to) };
  const taken = list.map((w) => w.id);

  if (operation.op === 'add') {
    return { windows: [...list, { id: newWindowId(fields, now, taken), ...fields }], replaced: null };
  }

  const at = indexOf(operation.id);
  if (at < 0) throw windowGone();
  const old = list[at];
  // Saving a window unchanged is not an edit: it keeps its id and nothing is recorded.
  if (old.name === fields.name && utcInstant(old.from) === utcInstant(fields.from) && utcInstant(old.to) === utcInstant(fields.to)) {
    return { windows: list, replaced: null };
  }
  const id = newWindowId(fields, now, taken);
  return { windows: list.map((w, i) => (i === at ? { id, ...fields } : w)), replaced: { from: old.id, to: id } };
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

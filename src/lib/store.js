// Forge KVS access for policy and overrides. Each override is its own key, so two
// approvers recording at once never overwrite each other (no read-modify-write list).

import { kvs, WhereConditions } from '@forge/kvs';
import { normalizePolicy, FAIL_CLOSED_KEYS } from '../policy/defaults.js';
import { pruneOverrides } from '../policy/engine.js';
import { randomUUID } from 'node:crypto';
import { PolicyError, validatePolicy, diffPolicy, applyWindowOperation, isClearInvalid, historyKey, sortHistory, HISTORY_SHOWN } from '../policy/admin.js';

const POLICY_KEY = 'policy:v1';
const POLICY_HISTORY_PREFIX = 'policy-history:v1:';
const OVERRIDE_PREFIX = 'override:v1:';
const PAGE_SIZE = 100;
const MAX_PAGES = 10;

// KVS keys allow [a-zA-Z0-9:._-#] and spaces; map anything else to '-'. The engine still
// compares override.target exactly, so a key collision can never apply the wrong override.
export const keyPart = (s) => String(s).toUpperCase().replace(/[^A-Z0-9:._-]/g, '-');

// Policy layers, lowest to highest: built-in defaults, the SHIPFENCE_POLICY Forge
// variable (JSON, set with `forge variables set`), then the policy saved in app storage.
//
// A layer that is there but cannot be read cannot simply be ignored: a freeze window or a
// release limit written in it would be switched off without notice. That is a variable that
// is set but is not a JSON object, or a storage record that is not an object (damaged
// storage). For such a layer the two fail-closed keys are given a value that can never be
// valid, so their rules block with POLICY_INVALID until it is repaired. Every other key
// falls back to its default, which is the strict value. No variable, or nothing stored, is
// not an unreadable layer: the layer is empty.
const UNREADABLE_VARIABLE = 'unreadable SHIPFENCE_POLICY variable';
const UNREADABLE_STORAGE = 'unreadable stored policy';
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const unreadableLayer = (marker) => Object.fromEntries(FAIL_CLOSED_KEYS.map((key) => [key, marker]));

function envState() {
  const raw = process.env.SHIPFENCE_POLICY;
  if (!raw) return { layer: {}, unreadable: false };
  try {
    const parsed = JSON.parse(raw);
    if (isPlainObject(parsed)) return { layer: parsed, unreadable: false };
  } catch {
    // Not JSON: handled below, the same as JSON that is not an object.
  }
  return { layer: unreadableLayer(UNREADABLE_VARIABLE), unreadable: true };
}

function storedState(record) {
  if (record === undefined || record === null) return { layer: {}, unreadable: false };
  if (isPlainObject(record)) return { layer: record, unreadable: false };
  return { layer: unreadableLayer(UNREADABLE_STORAGE), unreadable: true };
}

/**
 * The policy layers as they are right now. `raw` is the policy as configured (may be
 * partial or invalid; the engine normalises it). `stored` is the storage layer on its own:
 * what a save writes back when it must leave a key exactly as it is.
 */
export async function loadPolicyLayers() {
  const env = envState();
  const stored = storedState(await kvs.get(POLICY_KEY));
  // The values themselves are never logged.
  if (env.unreadable) console.warn('SHIPFENCE_POLICY is not a JSON object; change freezes and the release limit block until it is corrected');
  if (stored.unreadable) console.warn('the stored policy is not an object; change freezes and the release limit block until it is repaired');
  return {
    raw: { ...env.layer, ...stored.layer },
    env: env.layer,
    stored: stored.layer,
    variableUnreadable: env.unreadable,
    storageUnreadable: stored.unreadable,
  };
}

/** The policy as configured (may be partial or invalid); the engine normalises it. */
export async function loadStoredPolicy() {
  return (await loadPolicyLayers()).raw;
}

/**
 * Every `{ key, value }` under a key prefix, up to `maxPages` pages. `complete` is false
 * when there was more to read than the cap allows, so a caller that must not act on a
 * partial list can tell.
 */
export async function queryEntries(prefix, maxPages = MAX_PAGES) {
  const entries = [];
  let cursor;
  for (let page = 0; page < maxPages; page += 1) {
    let q = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(PAGE_SIZE);
    if (cursor) q = q.cursor(cursor);
    const { results, nextCursor } = await q.getMany();
    entries.push(...results.map((r) => ({ key: r.key, value: r.value })));
    if (!nextCursor) return { entries, complete: true };
    cursor = nextCursor;
  }
  return { entries, complete: false };
}

async function queryAll(prefix, maxPages = MAX_PAGES) {
  return (await queryEntries(prefix, maxPages)).entries.map((e) => e.value);
}

/** Recent policy changes, newest first: [{ at, by, action, changes }]. Entries are never deleted. */
export async function loadPolicyHistory(limit = HISTORY_SHOWN) {
  // Read every page and sort here: the order storage returns keys in is not documented,
  // so the newest entry must never depend on it.
  return sortHistory(await queryAll(POLICY_HISTORY_PREFIX)).slice(0, limit);
}

/**
 * Write the history entry for a change from the policy as configured (`raw`, which may hold
 * invalid values) to `after`. A stored value that was invalid and is now replaced is always
 * recorded, even when its fallback equals the new value: for the fail-closed keys that
 * replacement is the moment every gate stops blocking. `stillInvalid` names keys that stay
 * invalid after the change, so nothing was replaced for them.
 */
async function recordPolicyChange(raw, after, { by, now, action, stillInvalid = [], replaced = null }) {
  const { policy: before, invalid } = normalizePolicy(raw);
  const changes = diffPolicy(before, after, { raw, invalid: invalid.filter((key) => !stillInvalid.includes(key)), replaced });
  if (changes.length === 0) return changes;
  const at = new Date(now).toISOString();
  await kvs.set(historyKey(POLICY_HISTORY_PREFIX, at, randomUUID()), { at, by: by ?? null, action, changes });
  return changes;
}

/**
 * Replace the storage record (`record`), or remove it (`null`). What the gate will use
 * afterwards is worked out from the new record, so the history says exactly what changed,
 * and a value that is still invalid afterwards is never reported as replaced. The change
 * is written to the history first, so a policy change is never unrecorded.
 */
async function commit(layers, record, { by, now, action, replaced = null }) {
  const { policy: after, invalid: stillInvalid } = normalizePolicy({ ...layers.env, ...(record ?? {}) });
  const changes = await recordPolicyChange(layers.raw, after, { by, now, action, stillInvalid, replaced });
  if (record === null) await kvs.delete(POLICY_KEY);
  else await kvs.set(POLICY_KEY, record);
  return { policy: after, changes };
}

/**
 * Replace the stored policy, except the change freeze windows. Strict: any invalid value
 * in the candidate rejects the save (PolicyError).
 *
 * Windows change only through saveFreezeWindows and resetPolicy. A `freezeWindows` in the
 * candidate is ignored and the windows are taken from storage at this moment, so a page
 * loaded before another admin added a window can never delete it.
 *
 * That holds when the stored windows are not valid too. This save does not repair them: it
 * leaves the storage layer's `freezeWindows` exactly as it is, so the gate keeps blocking
 * with POLICY_INVALID. Clearing them is its own recorded action (`clear-invalid` on
 * saveFreezeWindows, or a reset), never a side effect of saving something else. A setting
 * that is on the saved form, such as `maxUnfinishedIssues`, is different: saving a valid
 * value over an invalid one is what the admin asked for, and it is recorded.
 */
export async function savePolicy(candidate, { by, now = new Date() } = {}) {
  const layers = await loadPolicyLayers();
  const { policy: current, invalid } = normalizePolicy(layers.raw);
  const settings = isPlainObject(candidate) ? candidate : {};
  const clean = validatePolicy({ ...settings, freezeWindows: current.freezeWindows });
  if (!invalid.includes('freezeWindows')) return commit(layers, clean, { by, now, action: 'save' });

  const { freezeWindows: _placeholder, ...record } = clean;
  if (Object.hasOwn(layers.stored, 'freezeWindows')) record.freezeWindows = layers.stored.freezeWindows;
  return commit(layers, record, { by, now, action: 'save' });
}

/**
 * Apply one change to the freeze windows and change nothing else: add one, edit one by id,
 * delete one by id, or `clear-invalid`.
 *
 * Add, edit and delete are applied to the windows as stored at this moment, not to a list
 * the page sent. The rest of the candidate is the policy exactly as configured, not a
 * normalised copy, so this save can never quietly replace another invalid stored value with
 * its default: strict validation rejects the save and names that setting instead. They are
 * refused while the stored windows are not valid: adding a window must not make an
 * unreadable list disappear.
 *
 * `clear-invalid` is the explicit repair for stored windows that are not valid. It is
 * accepted only then, sets them to an empty list and is recorded. It touches no other key
 * of the storage layer, so another invalid value stays as it is and keeps blocking.
 */
export async function saveFreezeWindows(operation, { by, now = new Date() } = {}) {
  const layers = await loadPolicyLayers();
  const { policy: current, invalid } = normalizePolicy(layers.raw);
  const windowsInvalid = invalid.includes('freezeWindows');

  if (isClearInvalid(operation)) {
    if (!windowsInvalid) {
      throw new PolicyError('The stored change freezes are valid, so there is nothing to clear. Delete a window, or use Reset to defaults.', ['freezeWindows']);
    }
    return commit(layers, { ...layers.stored, freezeWindows: [] }, { by, now, action: 'clear-invalid' });
  }
  if (windowsInvalid) {
    throw new PolicyError('The stored change freezes cannot be read, so every gate is blocked. Clear them on the Change freezes tab first.', ['freezeWindows']);
  }
  const { windows, replaced } = applyWindowOperation(current.freezeWindows, operation, now);
  return commit(layers, validatePolicy({ ...layers.raw, freezeWindows: windows }), { by, now, action: 'save', replaced });
}

/**
 * Remove the stored policy: back to the SHIPFENCE_POLICY variable and the built-in defaults.
 * This is the one action that clears every stored freeze window.
 */
export async function resetPolicy({ by, now = new Date() } = {}) {
  return commit(await loadPolicyLayers(), null, { by, now, action: 'reset' });
}

export async function loadOverrides(target, now) {
  const all = await queryAll(`${OVERRIDE_PREFIX}${keyPart(target)}:`);
  // Expired records stay in storage as the audit trail; only live ones are returned.
  return pruneOverrides(all, now);
}

export async function saveOverride(override) {
  await kvs.set(`${OVERRIDE_PREFIX}${keyPart(override.target)}:${override.id}`, override);
}

const PROBE_PREFIX = 'health-probe:v1:';

/**
 * Setup check: write one throwaway record, read it back and delete it. Returns `{ ok }`, or
 * `{ ok: false, step }` naming the step that failed: `write`, `read`, `mismatch` or
 * `delete`. Never throws. The record is deleted whichever step failed.
 */
export async function probeStorage() {
  const key = `${PROBE_PREFIX}${randomUUID()}`;
  const token = randomUUID();
  let step = 'write';
  let result;
  try {
    await kvs.set(key, { probe: token });
    step = 'read';
    const back = await kvs.get(key);
    result = back !== null && typeof back === 'object' && back.probe === token ? { ok: true } : { ok: false, step: 'mismatch' };
  } catch {
    result = { ok: false, step };
  }
  try {
    await kvs.delete(key);
  } catch {
    if (result.ok) result = { ok: false, step: 'delete' };
  }
  return result;
}

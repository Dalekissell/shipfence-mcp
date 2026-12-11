// Forge KVS access for policy and overrides. Each override is its own key, so two
// approvers recording at once never overwrite each other (no read-modify-write list).

import { kvs, WhereConditions } from '@forge/kvs';
import { normalizePolicy, FAIL_CLOSED_KEYS } from '../policy/defaults.js';
import { pruneOverrides } from '../policy/engine.js';
import { randomUUID } from 'node:crypto';
import { validatePolicy, diffPolicy, applyWindowOperation, historyKey, sortHistory, HISTORY_SHOWN } from '../policy/admin.js';

const POLICY_KEY = 'policy:v1';
const POLICY_HISTORY_PREFIX = 'policy-history:v1:';
const OVERRIDE_PREFIX = 'override:v1:';
const PAGE_SIZE = 100;
const MAX_PAGES = 10;

// KVS keys allow [a-zA-Z0-9:._-#] and spaces; map anything else to '-'. The engine still
// compares override.target exactly, so a key collision can never apply the wrong override.
const keyPart = (s) => String(s).toUpperCase().replace(/[^A-Z0-9:._-]/g, '-');

// Policy layers, lowest to highest: built-in defaults, the SHIPFENCE_POLICY Forge
// variable (JSON, set with `forge variables set`), then the policy saved in app storage.
//
// A variable that is set but is not a JSON object cannot simply be ignored: a freeze window
// or a release limit written in it would be switched off without notice. The two fail-closed
// keys are given a value that can never be valid, so their rules block with POLICY_INVALID
// until the variable is corrected or a policy is saved. Every other key falls back to its
// default, which is the strict value.
const UNREADABLE_VARIABLE = 'unreadable SHIPFENCE_POLICY variable';

function envState() {
  const raw = process.env.SHIPFENCE_POLICY;
  if (!raw) return { policy: {}, unreadable: false };
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { policy: parsed, unreadable: false };
  } catch {
    // Not JSON: handled below, the same as JSON that is not an object.
  }
  return { policy: Object.fromEntries(FAIL_CLOSED_KEYS.map((key) => [key, UNREADABLE_VARIABLE])), unreadable: true };
}

function envPolicy() {
  const { policy, unreadable } = envState();
  // The value itself is never logged.
  if (unreadable) console.warn('SHIPFENCE_POLICY is not a JSON object; change freezes and the release limit block until it is corrected');
  return policy;
}

/** True when the SHIPFENCE_POLICY variable is set but could not be read as a JSON object. */
export const policyVariableUnreadable = () => envState().unreadable;

/** The policy as configured (may be partial or invalid); the engine normalises it. */
export async function loadStoredPolicy() {
  const stored = (await kvs.get(POLICY_KEY)) ?? {};
  return { ...envPolicy(), ...stored };
}

async function queryAll(prefix, maxPages = MAX_PAGES) {
  const all = [];
  let cursor;
  for (let page = 0; page < maxPages; page += 1) {
    let q = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(PAGE_SIZE);
    if (cursor) q = q.cursor(cursor);
    const { results, nextCursor } = await q.getMany();
    all.push(...results.map((r) => r.value));
    if (!nextCursor) break;
    cursor = nextCursor;
  }
  return all;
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

// Strict: any invalid value rejects the write (PolicyError). The change is written to the
// history first, so a policy change is never unrecorded.
async function writePolicy(raw, candidate, { by, now, replaced = null }) {
  const clean = validatePolicy(candidate);
  const changes = await recordPolicyChange(raw, clean, { by, now, action: 'save', replaced });
  await kvs.set(POLICY_KEY, clean);
  return { policy: clean, changes };
}

/**
 * Replace the stored policy, except the change freeze windows. Windows change only through
 * saveFreezeWindows and resetPolicy: a `freezeWindows` in the candidate is ignored and the
 * windows are taken from storage at this moment, so a page loaded before another admin
 * added a window can never delete it. A stored window list that is not valid holds no
 * window the gate can use; it is replaced by an empty list, and that is recorded.
 */
export async function savePolicy(candidate, { by, now = new Date() } = {}) {
  const raw = await loadStoredPolicy();
  const { policy: stored } = normalizePolicy(raw);
  const settings = candidate && typeof candidate === 'object' && !Array.isArray(candidate) ? candidate : {};
  return writePolicy(raw, { ...settings, freezeWindows: stored.freezeWindows }, { by, now });
}

/**
 * Apply one change to the freeze windows (add one, edit one by id, delete one by id) and
 * change nothing else. The change is applied to the windows as stored at this moment, not
 * to a list the page sent. The rest of the candidate is the policy exactly as configured,
 * not a normalised copy, so this save can never quietly replace another invalid stored
 * value with its default: strict validation rejects the save and names that setting instead.
 */
export async function saveFreezeWindows(operation, { by, now = new Date() } = {}) {
  const raw = await loadStoredPolicy();
  const { policy: stored } = normalizePolicy(raw);
  const { windows, replaced } = applyWindowOperation(stored.freezeWindows, operation, now);
  return writePolicy(raw, { ...raw, freezeWindows: windows }, { by, now, replaced });
}

/**
 * Remove the stored policy: back to the SHIPFENCE_POLICY variable and the built-in defaults.
 * This is the one action that clears every stored freeze window.
 */
export async function resetPolicy({ by, now = new Date() } = {}) {
  const raw = await loadStoredPolicy();
  const { policy: after, invalid: stillInvalid } = normalizePolicy(envPolicy());
  const changes = await recordPolicyChange(raw, after, { by, now, action: 'reset', stillInvalid });
  await kvs.delete(POLICY_KEY);
  return { policy: after, changes };
}

export async function loadOverrides(target, now) {
  const all = await queryAll(`${OVERRIDE_PREFIX}${keyPart(target)}:`);
  // Expired records stay in storage as the audit trail; only live ones are returned.
  return pruneOverrides(all, now);
}

export async function saveOverride(override) {
  await kvs.set(`${OVERRIDE_PREFIX}${keyPart(override.target)}:${override.id}`, override);
}

// Forge KVS access for policy and overrides. Each override is its own key, so two
// approvers recording at once never overwrite each other (no read-modify-write list).

import { kvs, WhereConditions } from '@forge/kvs';
import { normalizePolicy } from '../policy/defaults.js';
import { pruneOverrides } from '../policy/engine.js';
import { randomUUID } from 'node:crypto';
import { validatePolicy, diffPolicy, historyKey, sortHistory, HISTORY_SHOWN } from '../policy/admin.js';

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
function envPolicy() {
  const raw = process.env.SHIPFENCE_POLICY;
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    console.warn('SHIPFENCE_POLICY is not valid JSON; ignored');
    return {};
  }
}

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

async function recordPolicyChange(before, after, { by, now, action }) {
  const changes = diffPolicy(before, after);
  if (changes.length === 0) return changes;
  const at = new Date(now).toISOString();
  await kvs.set(historyKey(POLICY_HISTORY_PREFIX, at, randomUUID()), { at, by: by ?? null, action, changes });
  return changes;
}

/**
 * Replace the stored policy. Strict: any invalid value rejects the save (PolicyError).
 * The change is written to the history first, so a policy change is never unrecorded.
 */
export async function savePolicy(candidate, { by, now = new Date() } = {}) {
  const clean = validatePolicy(candidate);
  const { policy: before } = normalizePolicy(await loadStoredPolicy());
  const changes = await recordPolicyChange(before, clean, { by, now, action: 'save' });
  await kvs.set(POLICY_KEY, clean);
  return { policy: clean, changes };
}

/**
 * Replace the change freeze windows and nothing else. The rest of the candidate is the
 * policy exactly as configured, not a normalised copy, so this save can never quietly
 * replace another invalid stored value with its default: strict validation rejects the
 * save and names that setting instead.
 */
export async function saveFreezeWindows(windows, { by, now = new Date() } = {}) {
  return savePolicy({ ...(await loadStoredPolicy()), freezeWindows: windows }, { by, now });
}

/** Remove the stored policy: back to the SHIPFENCE_POLICY variable and the built-in defaults. */
export async function resetPolicy({ by, now = new Date() } = {}) {
  const { policy: before } = normalizePolicy(await loadStoredPolicy());
  const { policy: after } = normalizePolicy(envPolicy());
  const changes = await recordPolicyChange(before, after, { by, now, action: 'reset' });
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

// Forge KVS access for policy and overrides. Each override is its own key, so two
// approvers recording at once never overwrite each other (no read-modify-write list).

import { kvs, WhereConditions } from '@forge/kvs';
import { normalizePolicy } from '../policy/defaults.js';
import { pruneOverrides } from '../policy/engine.js';

const POLICY_KEY = 'policy:v1';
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

export async function savePolicy(policy) {
  const { policy: clean, invalid } = normalizePolicy(policy);
  if (invalid.length) throw new Error(`Invalid policy values: ${invalid.join(', ')}`);
  await kvs.set(POLICY_KEY, clean);
  return clean;
}

export async function loadOverrides(target, now) {
  const prefix = `${OVERRIDE_PREFIX}${keyPart(target)}:`;
  const all = [];
  let cursor;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    let q = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(PAGE_SIZE);
    if (cursor) q = q.cursor(cursor);
    const { results, nextCursor } = await q.getMany();
    all.push(...results.map((r) => r.value));
    if (!nextCursor) break;
    cursor = nextCursor;
  }
  // Expired records stay in storage as the audit trail; only live ones are returned.
  return pruneOverrides(all, now);
}

export async function saveOverride(override) {
  await kvs.set(`${OVERRIDE_PREFIX}${keyPart(override.target)}:${override.id}`, override);
}

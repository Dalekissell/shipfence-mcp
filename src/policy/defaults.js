// Default policy thresholds and the normaliser that turns stored (possibly partial or
// hand-edited) policy into a complete, type-safe object. Pure: no Forge imports.

export const DEFAULT_POLICY = Object.freeze({
  maxOpenBlockers: 0,
  blockerPriorities: Object.freeze(['Highest', 'Blocker']),
  blockerLabels: Object.freeze(['security-critical']),
  blockOnActiveP1: true,
  warnOnActiveP2: true,
  requireRollbackRunbook: true,
  maxStaleDocDays: 30,
  allowOverrides: true,
  maxOverrideHours: 72,
  allowMcpOverrides: true,
  failClosed: true,
  checkIncidents: true,
  incidentProjectKeys: Object.freeze([]),
  incidentIssueTypes: Object.freeze(['Incident', '[System] Incident']),
  freezeWindows: Object.freeze([]),
  maxUnfinishedIssues: null,
});

// Every number has a ceiling: a threshold large enough to switch a rule off is rejected,
// and nothing can overflow a date or a query.
export const LIMITS = Object.freeze({
  maxOpenBlockers: 100,
  maxStaleDocDays: 3650,
  maxOverrideHours: 720,
  listItems: 50,
  itemLength: 100,
  freezeWindows: 20,
  freezeNameLength: 60,
  freezeSpanDays: 366,
  maxUnfinishedIssues: 1000,
});

/**
 * Keys whose default means "rule off". For every other key the default is the strict value,
 * so falling back to it can only tighten the gate. For these, falling back would silently
 * switch a rule off, so an invalid stored value is reported in `blocking` and the engine
 * blocks the rule with POLICY_INVALID instead.
 */
export const FAIL_CLOSED_KEYS = Object.freeze(['freezeWindows', 'maxUnfinishedIssues']);

const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_KEYS = Object.freeze(['id', 'name', 'from', 'to']);
const WINDOW_ID = /^[a-z0-9-]{1,32}$/;
// The same character set as a service name (policy/inputs.js), up to 60 characters.
const WINDOW_NAME = new RegExp(`^[A-Za-z0-9][A-Za-z0-9 ._-]{0,${LIMITS.freezeNameLength - 1}}$`);
// A UTC instant, written with a trailing Z. Offsets and local times are rejected: a window
// that starts at a different moment than the admin meant is worse than a rejected save.
const UTC_INSTANT = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,3})?)?Z$/;

/** Milliseconds for a strict ISO-8601 UTC instant, or NaN. No clock is read. */
export function utcInstant(value) {
  if (typeof value !== 'string' || !UTC_INSTANT.test(value)) return NaN;
  const t = Date.parse(value);
  // A day that does not exist (30 February) must not roll over into the next month.
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 16) !== value.slice(0, 16)) return NaN;
  return t;
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function isFreezeWindow(w) {
  if (!isPlainObject(w)) return false;
  const keys = Object.keys(w);
  // Exactly the four known fields. An extra field (a project list, an effect) would be an
  // intention this version cannot honour, so it is rejected rather than dropped.
  if (keys.length !== WINDOW_KEYS.length || !WINDOW_KEYS.every((k) => Object.hasOwn(w, k))) return false;
  if (typeof w.id !== 'string' || !WINDOW_ID.test(w.id)) return false;
  if (typeof w.name !== 'string' || !WINDOW_NAME.test(w.name)) return false;
  const from = utcInstant(w.from);
  const to = utcInstant(w.to);
  if (Number.isNaN(from) || Number.isNaN(to)) return false;
  return from < to && to - from <= LIMITS.freezeSpanDays * DAY_MS;
}

const isFreezeWindowList = (v) =>
  Array.isArray(v) && v.length <= LIMITS.freezeWindows && v.every(isFreezeWindow) && new Set(v.map((w) => w.id)).size === v.length;

// Stored in one spelling, so two saves of the same window never show as a change.
const cleanWindow = (w) => ({ id: w.id, name: w.name, from: new Date(utcInstant(w.from)).toISOString(), to: new Date(utcInstant(w.to)).toISOString() });

const intIn = (min, max) => (v) => Number.isInteger(v) && v >= min && v <= max;
const isBool = (v) => typeof v === 'boolean';
const isName = (s) => typeof s === 'string' && s.trim() !== '' && s.length <= LIMITS.itemLength;
const isStringList = (v) => Array.isArray(v) && v.length > 0 && v.length <= LIMITS.listItems && v.every(isName);
const isKeyList = (v) =>
  Array.isArray(v) && v.length <= LIMITS.listItems && v.every((s) => typeof s === 'string' && /^[A-Z][A-Z0-9_]{1,9}$/.test(s));
const isUnfinishedLimit = (v) => v === null || intIn(0, LIMITS.maxUnfinishedIssues)(v);

const CHECKS = {
  maxOpenBlockers: intIn(0, LIMITS.maxOpenBlockers),
  blockerPriorities: isStringList,
  blockerLabels: isStringList,
  blockOnActiveP1: isBool,
  warnOnActiveP2: isBool,
  requireRollbackRunbook: isBool,
  maxStaleDocDays: intIn(1, LIMITS.maxStaleDocDays),
  allowOverrides: isBool,
  maxOverrideHours: intIn(1, LIMITS.maxOverrideHours),
  allowMcpOverrides: isBool,
  failClosed: isBool,
  checkIncidents: isBool,
  incidentProjectKeys: isKeyList,
  incidentIssueTypes: isStringList,
  freezeWindows: isFreezeWindowList,
  maxUnfinishedIssues: isUnfinishedLimit,
};

const copyOf = (key, value) => {
  if (key === 'freezeWindows') return value.map(cleanWindow);
  return Array.isArray(value) ? [...value] : value;
};

/**
 * Merge stored policy over the defaults. Unknown keys are dropped; invalid values fall
 * back to the default and are reported, so a bad edit can never silently loosen the gate.
 *
 * `invalid` names every key with an invalid stored value. `blocking` is the part of it in
 * FAIL_CLOSED_KEYS: for those the default is "off", so the engine blocks instead of using it.
 */
export function normalizePolicy(stored) {
  const policy = {};
  const invalid = [];
  const src = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
  for (const [key, check] of Object.entries(CHECKS)) {
    const ok = key in src && check(src[key]);
    if (key in src && !ok) invalid.push(key);
    policy[key] = copyOf(key, ok ? src[key] : DEFAULT_POLICY[key]);
  }
  return { policy, invalid, blocking: invalid.filter((key) => FAIL_CLOSED_KEYS.includes(key)) };
}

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
  incidentProjectKeys: Object.freeze([]),
  incidentIssueTypes: Object.freeze(['Incident', '[System] Incident']),
});

const isNonNegInt = (v) => Number.isInteger(v) && v >= 0;
const isPosInt = (v) => Number.isInteger(v) && v > 0;
const isBool = (v) => typeof v === 'boolean';
const isStringList = (v) =>
  Array.isArray(v) && v.length > 0 && v.every((s) => typeof s === 'string' && s.trim() !== '');

const isKeyList = (v) => Array.isArray(v) && v.every((s) => typeof s === 'string' && /^[A-Z][A-Z0-9_]{1,9}$/.test(s));

const CHECKS = {
  maxOpenBlockers: isNonNegInt,
  blockerPriorities: isStringList,
  blockerLabels: isStringList,
  blockOnActiveP1: isBool,
  warnOnActiveP2: isBool,
  requireRollbackRunbook: isBool,
  maxStaleDocDays: isPosInt,
  allowOverrides: isBool,
  maxOverrideHours: isPosInt,
  allowMcpOverrides: isBool,
  failClosed: isBool,
  incidentProjectKeys: isKeyList,
  incidentIssueTypes: isStringList,
};

/**
 * Merge stored policy over the defaults. Unknown keys are dropped; invalid values fall
 * back to the default and are reported, so a bad edit can never silently loosen the gate.
 */
export function normalizePolicy(stored) {
  const policy = {};
  const invalid = [];
  const src = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
  for (const [key, check] of Object.entries(CHECKS)) {
    if (key in src && !check(src[key])) invalid.push(key);
    const value = key in src && check(src[key]) ? src[key] : DEFAULT_POLICY[key];
    policy[key] = Array.isArray(value) ? [...value] : value;
  }
  return { policy, invalid };
}

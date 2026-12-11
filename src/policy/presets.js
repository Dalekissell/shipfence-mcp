// Policy presets for the admin page. Pure: no Forge imports.
//
// Each preset is a complete policy, so it can be validated and saved like any other. A
// preset only fills the form: nothing changes until the admin saves, and the save goes
// through the same strict validation and change history as a hand-made edit.
//
// No preset turns off `failClosed`. An unreadable source that passes silently is the
// failure this gate exists to stop; turning it off stays a deliberate, recorded hand edit.

import { DEFAULT_POLICY } from './defaults.js';

const preset = (over) => Object.freeze({ ...DEFAULT_POLICY, ...over });

export const PRESETS = Object.freeze({
  strict: preset({ maxStaleDocDays: 14, maxOverrideHours: 24, allowMcpOverrides: false }),
  standard: preset({}),
  relaxed: preset({ maxOpenBlockers: 1, warnOnActiveP2: false, requireRollbackRunbook: false, maxStaleDocDays: 90, allowMcpOverrides: false }),
});

export const PRESET_NAMES = Object.freeze(Object.keys(PRESETS));

/**
 * The settings a preset decides. The rest describe this site, not a strictness level:
 * incident type and project names, the change freeze calendar and the unfinished-work
 * limit. Applying a preset keeps them, so a preset can never delete a freeze window or
 * switch a configured limit off.
 */
export const PRESET_KEYS = Object.freeze([
  'maxOpenBlockers',
  'blockerPriorities',
  'blockerLabels',
  'checkIncidents',
  'blockOnActiveP1',
  'warnOnActiveP2',
  'requireRollbackRunbook',
  'maxStaleDocDays',
  'allowOverrides',
  'allowMcpOverrides',
  'maxOverrideHours',
  'failClosed',
]);

const copy = (v) => (Array.isArray(v) ? [...v] : v);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** `current` with the preset's settings filled in. An unknown name changes nothing. */
export function applyPreset(name, current = {}) {
  const out = {};
  for (const [key, value] of Object.entries(current)) out[key] = copy(value);
  if (!Object.hasOwn(PRESETS, name)) return out;
  for (const key of PRESET_KEYS) out[key] = copy(PRESETS[name][key]);
  return out;
}

/** The preset whose settings this policy matches, or 'custom'. */
export function detectPreset(policy) {
  if (!policy || typeof policy !== 'object') return 'custom';
  return PRESET_NAMES.find((name) => PRESET_KEYS.every((key) => same(policy[key], PRESETS[name][key]))) || 'custom';
}

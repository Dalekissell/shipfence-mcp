import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { PRESETS, PRESET_NAMES, PRESET_KEYS, applyPreset, detectPreset } from '../src/policy/presets.js';
import { DEFAULT_POLICY, normalizePolicy } from '../src/policy/defaults.js';
import { validatePolicy, diffPolicy } from '../src/policy/admin.js';

const DEFAULTS = normalizePolicy({}).policy;
const WINDOW = { id: 'holiday', name: 'Holiday freeze', from: '2026-12-20T00:00:00.000Z', to: '2027-01-02T00:00:00.000Z' };

describe('policy presets', () => {
  test('there are three: strict, standard, relaxed', () => {
    assert.deepEqual([...PRESET_NAMES], ['strict', 'standard', 'relaxed']);
  });
  test('each preset is a complete policy that passes strict validation unchanged', () => {
    for (const name of PRESET_NAMES) {
      assert.deepEqual(Object.keys(PRESETS[name]), Object.keys(DEFAULT_POLICY), name);
      const { policy, invalid } = normalizePolicy(PRESETS[name]);
      assert.deepEqual(invalid, [], name);
      assert.deepEqual(validatePolicy(PRESETS[name]), policy, name);
      assert.equal(JSON.stringify(policy), JSON.stringify(PRESETS[name]), name);
    }
  });
  test('standard is the default policy', () => {
    assert.deepEqual(validatePolicy(PRESETS.standard), DEFAULTS);
    assert.deepEqual(diffPolicy(DEFAULTS, validatePolicy(PRESETS.standard)), []);
  });
  test('no preset turns failClosed off', () => {
    for (const name of PRESET_NAMES) assert.equal(PRESETS[name].failClosed, true, name);
    assert.ok(PRESET_KEYS.includes('failClosed'));
  });
  test('strict tightens and relaxed loosens exactly the listed settings', () => {
    const changed = (name) => Object.fromEntries(diffPolicy(DEFAULTS, validatePolicy(PRESETS[name])).map((c) => [c.key, c.to]));
    assert.deepEqual(changed('strict'), { maxStaleDocDays: 14, maxOverrideHours: 24, allowMcpOverrides: false });
    assert.deepEqual(changed('relaxed'), { maxOpenBlockers: 1, warnOnActiveP2: false, requireRollbackRunbook: false, maxStaleDocDays: 90, allowMcpOverrides: false });
  });
  test('presets are frozen: using one cannot change it', () => {
    assert.ok(Object.isFrozen(PRESETS) && PRESET_NAMES.every((name) => Object.isFrozen(PRESETS[name])));
    applyPreset('strict', DEFAULTS).blockerLabels.push('x');
    assert.deepEqual(PRESETS.strict.blockerLabels, ['security-critical']);
  });
  test('applying a preset keeps the site settings: incident names, freeze windows and the release limit', () => {
    const current = { ...DEFAULTS, failClosed: false, incidentIssueTypes: ['Outage'], incidentProjectKeys: ['OPS'], freezeWindows: [WINDOW], maxUnfinishedIssues: 3 };
    for (const name of PRESET_NAMES) {
      const next = applyPreset(name, current);
      assert.deepEqual(next.incidentIssueTypes, ['Outage'], name);
      assert.deepEqual(next.incidentProjectKeys, ['OPS'], name);
      assert.deepEqual(next.freezeWindows, [WINDOW], name);
      assert.equal(next.maxUnfinishedIssues, 3, name);
      assert.equal(next.failClosed, true, name);
      for (const key of PRESET_KEYS) assert.deepEqual(next[key], PRESETS[name][key], `${name} ${key}`);
      assert.deepEqual(validatePolicy(next), next, name);
      assert.equal(detectPreset(next), name);
    }
  });
  test('with nothing to keep, a preset gives only the settings it decides', () => {
    assert.deepEqual(Object.keys(applyPreset('strict')).sort(), [...PRESET_KEYS].sort());
  });
  test('an unknown preset name changes nothing', () => {
    for (const name of ['custom', 'Strict', '__proto__', 'constructor', undefined]) assert.deepEqual(applyPreset(name, DEFAULTS), DEFAULTS, String(name));
  });
  test('detectPreset names the matching preset, or custom', () => {
    assert.equal(detectPreset(DEFAULTS), 'standard');
    assert.equal(detectPreset({ ...DEFAULTS, maxStaleDocDays: 31 }), 'custom');
    assert.equal(detectPreset({ ...PRESETS.strict, failClosed: false }), 'custom');
    for (const bad of [null, undefined, 'strict', {}]) assert.equal(detectPreset(bad), 'custom');
  });
});

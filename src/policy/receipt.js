// Receipts: a fingerprint of one gate run, and the pure helpers that compare and re-run
// stored runs.
//
// A receipt is a SHA-256 over a fixed, canonical description of the run. It is the
// fingerprint of the stored gate record: a receipt is only good when the engine wrote the
// matching record to app storage (lib/history.js). It is not a signature and shows nothing
// to someone who does not trust the app.
//
// Nothing here holds an issue summary, a page title, an account id, an approver name or an
// override reason. The projections below copy named fields only.
//
// Pure: `node:crypto` only. No Forge imports, no network, no clock.

import { createHash } from 'node:crypto';
import { evaluateGate, docAgeDays, ENGINE_VERSION, KIND } from './engine.js';
import { normalizePolicy } from './defaults.js';

export const RECEIPT_VERSION = 1;
export const FINGERPRINT = /^[0-9a-f]{64}$/;

// A page evidence id that is not the id of a page the gate read. The engine falls back to
// the page title when a page has no id, and a title must never reach a stored record.
const UNIDENTIFIED_PAGE = 'unidentified-page';
// Stands in for the approver and reason when a stored run is evaluated again.
const WITHHELD = 'withheld';
// Not a valid value for any policy key: makes the engine report the key as invalid again.
const INVALID_STORED_VALUE = 'invalid-stored-value';

/**
 * JSON with one spelling per value: object keys sorted, arrays in the order given, keys
 * with an undefined value left out. A value JSON cannot carry exactly (a number that is not
 * finite, a function, a symbol, a bigint) throws instead of being rewritten.
 */
export function canonicalJson(value) {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonicalJson: a number is not finite');
    return JSON.stringify(value);
  }
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  throw new TypeError(`canonicalJson: a ${typeof value} cannot be written`);
}

const sha256 = (value) => createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');

const text = (v) => (v === null || v === undefined ? null : String(v));
const textList = (v) => (Array.isArray(v) ? v.map(String) : []);
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
// A time as the engine would read it, kept in the form it arrived in.
const instant = (v) => (v instanceof Date ? (Number.isNaN(v.getTime()) ? null : v.toISOString()) : typeof v === 'string' || typeof v === 'number' ? v : null);

/** The effective policy's fingerprint. Accepts stored or normalised policy. */
export function policyHash(policy) {
  return sha256(normalizePolicy(policy).policy);
}

const cleanScope = (scope) => ({
  projectKey: text(scope?.projectKey),
  issueKey: text(scope?.issueKey),
  releaseTag: text(scope?.releaseTag),
  serviceName: text(scope?.serviceName),
});

const cleanRules = (rules) =>
  (Array.isArray(rules) ? rules : []).map((r) => ({ rule: String(r?.rule), status: String(r?.status), code: String(r?.code), ids: textList(r?.ids) }));

/**
 * What the engine was given, with everything a person wrote taken out. It is enough to run
 * the engine again and get the same verdict, score, statuses, codes and evidence ids.
 *
 * Issues, incidents and overrides are listed by key or id. Pages are listed in the order the
 * engine ranks them (age, then title), because the title that breaks a tie is not kept.
 *
 * `releaseTag` is the fix version name the release rule counted against, exactly as the
 * engine was given it. It can be a name the gate would not put in a query, so it can differ
 * from the release in the run's scope. Fix version names are kept as they are; the engine
 * cleans them the same way each time it compares them.
 */
export function projectInputs(input) {
  const { blocking } = normalizePolicy(input?.policy);
  const now = new Date(input?.now instanceof Date ? input.now.getTime() : input?.now).toISOString();
  const sources = input?.sources || {};
  const rows = (list) => (Array.isArray(list) ? list.filter((x) => x && typeof x === 'object') : []);
  const byKey = (a, b) => byCodeUnit(String(a.key), String(b.key));

  return {
    target: text(input?.target),
    serviceName: text(input?.serviceName),
    releaseTag: text(input?.releaseTag),
    gatedIssueKey: text(input?.gatedIssueKey),
    now,
    // Stored policy keys that were not valid and have no safe default: their rule blocks.
    policyBlocking: [...blocking].sort(),
    issues: rows(input?.issues)
      .map((i) => ({ key: text(i.key), priority: text(i.priority), labels: textList(i.labels), statusCategory: text(i.statusCategory), fixVersions: textList(i.fixVersions) }))
      .sort(byKey),
    incidents: rows(input?.incidents)
      .map((i) => ({ key: text(i.key), severity: text(i.severity), priority: text(i.priority), labels: textList(i.labels), services: textList(i.services), statusCategory: text(i.statusCategory) }))
      .sort(byKey),
    docs: rows(input?.docs)
      .map((d) => ({ doc: d, ageDays: docAgeDays(d, now) }))
      .sort((a, b) => a.ageDays - b.ageDays || String(a.doc.title).localeCompare(String(b.doc.title)))
      .map(({ doc }) => ({ id: text(doc.id), lastUpdated: instant(doc.lastUpdated) })),
    sources: {
      jira: { ok: sources.jira?.ok !== false },
      incidents: { ok: sources.incidents?.ok !== false, notApplicable: Boolean(sources.incidents?.notApplicable) },
      confluence: { ok: sources.confluence?.ok !== false },
      // False when the issue has a fix version whose name could not be read (lib/gate.js).
      release: { ok: sources.release?.ok !== false },
    },
    overrides: rows(input?.overrides)
      .map((o) => ({
        id: text(o.id),
        target: text(o.target),
        createdAt: instant(o.createdAt),
        expiresAt: instant(o.expiresAt),
        // Whether an approver and a reason were given. Neither is kept.
        attested: Boolean(o.approver && o.reason),
        covers: (Array.isArray(o.covers) ? o.covers : [])
          .filter((c) => c && typeof c === 'object')
          .map((c) => ({ rule: text(c.rule), code: text(c.code), ids: textList(c.ids).sort() })),
      }))
      .sort((a, b) => byCodeUnit(String(a.id), String(b.id))),
  };
}

export function inputsHash(inputs) {
  return sha256(inputs);
}

/** Each rule as `{ rule, status, code, ids }`: no messages and no labels, ids sorted. */
export function projectRules(rules, inputs) {
  const pageIds = new Set((inputs?.docs || []).map((d) => d.id).filter((id) => id !== null));
  const idOf = (e) => (e?.kind === KIND.PAGE && !pageIds.has(String(e.id)) ? UNIDENTIFIED_PAGE : String(e?.id));
  return (rules || []).map((r) => ({ rule: String(r.rule), status: String(r.status), code: String(r.code), ids: (r.evidence || []).map(idOf).sort() }));
}

/**
 * The state of a gate: what a person would call "the same answer". It leaves out the time
 * and the inputs, so two runs that agree on everything shown have the same state hash.
 */
export function stateHash(run) {
  return sha256({
    target: text(run?.target),
    scope: cleanScope(run?.scope),
    verdict: text(run?.verdict),
    rawVerdict: text(run?.rawVerdict),
    score: run?.score ?? null,
    rules: cleanRules(run?.rules),
    overrideId: text(run?.overrideId),
    policyHash: text(run?.policyHash),
  });
}

/** The receipt. Covers the state, the time, the engine version and the inputs' hash. */
export function fingerprint(run) {
  return sha256({
    v: run?.v ?? null,
    engine: run?.engine ?? null,
    target: text(run?.target),
    scope: cleanScope(run?.scope),
    at: text(run?.at),
    verdict: text(run?.verdict),
    rawVerdict: text(run?.rawVerdict),
    score: run?.score ?? null,
    rules: cleanRules(run?.rules),
    overrideId: text(run?.overrideId),
    policyHash: text(run?.policyHash),
    inputsHash: text(run?.inputsHash),
  });
}

/**
 * Everything a run record is built from, for one engine result and the input it came from.
 * `scope` is what was gated: `{ projectKey, issueKey, releaseTag, serviceName }`.
 */
export function describeRun(result, { scope, input }) {
  const inputs = projectInputs(input);
  const run = {
    v: RECEIPT_VERSION,
    engine: ENGINE_VERSION,
    target: text(result.target),
    scope: cleanScope(scope),
    at: text(result.evaluatedAt),
    verdict: text(result.verdict),
    rawVerdict: text(result.rawVerdict),
    verdictLabel: text(result.verdictLabel),
    score: result.score,
    rules: projectRules(result.rules, inputs),
    overrideId: text(result.override?.id),
    policy: normalizePolicy(result.policy).policy,
    policyHash: policyHash(result.policy),
    inputsHash: inputsHash(inputs),
  };
  return { ...run, stateHash: stateHash(run), fingerprint: fingerprint(run), inputs };
}

/**
 * What changed between two runs of the same gate. `previous` may be missing: then this is
 * the first run and nothing is compared.
 */
export function diffRuns(previous, current) {
  const label = (run) => (run.overrideId ? 'PASS (OVERRIDDEN)' : String(run.verdict));
  const change = (from, to) => (from === to ? null : { from, to });
  const empty = { first: !previous, changed: false, scope: null, verdict: null, rawVerdict: null, score: null, rules: [], policyChanged: false, override: null };
  if (!previous || !current) return empty;

  // What was checked. For an issue the release and service come from the issue itself, so a
  // change here means the issue was moved to another release or service, and the evidence
  // lists below are about a different set of items.
  const was = cleanScope(previous.scope);
  const now = cleanScope(current.scope);
  const scope = { releaseTag: change(was.releaseTag, now.releaseTag), serviceName: change(was.serviceName, now.serviceName) };

  const before = new Map(cleanRules(previous.rules).map((r) => [r.rule, r]));
  const after = new Map(cleanRules(current.rules).map((r) => [r.rule, r]));
  const rules = [];
  for (const rule of new Set([...after.keys(), ...before.keys()])) {
    const a = before.get(rule);
    const b = after.get(rule);
    const had = new Set(a ? a.ids : []);
    const has = new Set(b ? b.ids : []);
    const entry = {
      rule,
      status: change(a ? a.status : null, b ? b.status : null),
      code: change(a ? a.code : null, b ? b.code : null),
      added: [...has].filter((id) => !had.has(id)).sort(),
      removed: [...had].filter((id) => !has.has(id)).sort(),
    };
    if (entry.status || entry.code || entry.added.length || entry.removed.length) rules.push(entry);
  }

  const hadOverride = text(previous.overrideId);
  const hasOverride = text(current.overrideId);
  const diff = {
    first: false,
    scope: scope.releaseTag || scope.serviceName ? scope : null,
    verdict: change(label(previous), label(current)),
    rawVerdict: change(String(previous.rawVerdict), String(current.rawVerdict)),
    score: change(previous.score ?? null, current.score ?? null),
    rules,
    policyChanged: text(previous.policyHash) !== text(current.policyHash),
    override: hadOverride === hasOverride ? null : !hadOverride ? 'started' : !hasOverride ? 'ended' : 'replaced',
  };
  return { ...diff, changed: Boolean(diff.scope || diff.verdict || diff.rawVerdict || diff.score || rules.length || diff.policyChanged || diff.override) };
}

/**
 * Check a stored run against itself, then run the engine again on its inputs and policy at
 * the stored time and compare the verdict, the score, the override, the policy and each
 * rule's status, code and evidence ids with the record.
 *
 * Returns true, false, or 'inputs-not-stored' when the inputs were too large to keep. It is
 * false when any of these does not hold:
 *   - the record matches its own fingerprint;
 *   - the stored inputs and policy match their own hashes;
 *   - the stored inputs are for the record's target, time and scope;
 *   - the engine, run again, gives what the record says.
 *
 * True means the record is whole and the engine gives that answer for those inputs. It does
 * not show that Jira held that data, and it cannot tell a record that was rewritten as a
 * whole, hashes included, from the original. That needs the receipt as it was handed out,
 * for example in an audit comment.
 */
export function reproduce(record) {
  if (!record || typeof record !== 'object') return false;
  try {
    if (fingerprint(record) !== record.fingerprint) return false;
  } catch {
    return false;
  }
  if (record.inputs === null || record.inputs === undefined) return 'inputs-not-stored';
  try {
    const { inputs } = record;
    if (inputsHash(inputs) !== record.inputsHash) return false;
    if (policyHash(record.policy) !== record.policyHash) return false;
    // The inputs must be the ones for this record: same target, same time, same scope.
    const scope = cleanScope(record.scope);
    if (text(inputs.target) !== text(record.target)) return false;
    if (text(inputs.now) !== text(record.at)) return false;
    if (text(inputs.gatedIssueKey) !== scope.issueKey) return false;
    if (text(inputs.serviceName) !== scope.serviceName) return false;
    // The release the rule counted against can be a name the searches were not narrowed by
    // (the scope then has none). When the scope has a release, it is that one.
    if (scope.releaseTag !== null && text(inputs.releaseTag) !== scope.releaseTag) return false;

    const policy = { ...normalizePolicy(record.policy).policy };
    for (const key of inputs.policyBlocking || []) policy[key] = INVALID_STORED_VALUE;
    const result = evaluateGate({
      target: inputs.target,
      serviceName: inputs.serviceName,
      releaseTag: inputs.releaseTag,
      gatedIssueKey: inputs.gatedIssueKey,
      policy,
      now: inputs.now,
      issues: inputs.issues,
      incidents: inputs.incidents,
      docs: inputs.docs,
      overrides: (inputs.overrides || []).map(({ attested, ...o }) => (attested ? { ...o, approver: WITHHELD, reason: WITHHELD } : o)),
      sources: inputs.sources,
    });

    const same = (a, b) => canonicalJson(a) === canonicalJson(b);
    return (
      result.verdict === record.verdict &&
      result.rawVerdict === record.rawVerdict &&
      result.score === record.score &&
      text(result.override?.id) === text(record.overrideId) &&
      policyHash(result.policy) === record.policyHash &&
      same(projectRules(result.rules, inputs), cleanRules(record.rules))
    );
  } catch {
    return false;
  }
}

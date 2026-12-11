// Gate history and receipts in Forge KVS.
//
// History is a log of state changes, not of runs. Each evaluation reads the target's
// records once. If the newest record has the same state, nothing is written and that
// record's fingerprint is the receipt. If the state differs, one run record and one index
// key are written together. Opening the panel many times costs one read each and no writes.
//
//   gate-run:v1:<TARGET>:<inverted ms>:<fp16>   the run record (policy/receipt.js)
//   gate-receipt:v1:<fingerprint>               { target, runKey, at }, found by receipt
//
// Two rules hold on every path:
//   1. A history failure never changes a verdict. Nothing here touches the engine result.
//   2. A receipt is returned only when its record is in storage. If the read or the write
//      fails, the receipt is null and the caller is told the run was not recorded.
//
// Records hold keys, ids, statuses, codes, times and the policy. They hold no issue summary,
// page title, account id, approver name or override reason.

import { kvs } from '@forge/kvs';
import { describeRun, diffRuns, fingerprint, policyHash, FINGERPRINT } from '../policy/receipt.js';
import { keyPart, queryEntries } from './store.js';

export const RUN_PREFIX = 'gate-run:v1:';
export const RECEIPT_PREFIX = 'gate-receipt:v1:';
export const MAX_RUNS_PER_TARGET = 50;
export const MAX_INPUT_BYTES = 64 * 1024;
export const NOT_RECORDED = 'This run was not recorded.';
// Who asked. A run from the Rovo agent and a run from an MCP client reach the same action
// handler with nothing in the invocation that tells them apart, so both are recorded as
// `mcp`. `rovo` and `board` are accepted for the callers that will pass them.
export const VIA = Object.freeze(['panel', 'mcp', 'rovo', 'validator', 'board']);

// A target's records fit one page. More pages only exist when two targets share a key
// prefix or many records are pinned; past this cap the read is treated as failed.
const READ_PAGES = 5;
const DELETE_BATCH = 25;
const INVERT_FROM = 9999999999999;

const runPrefix = (target) => `${RUN_PREFIX}${keyPart(target)}:`;
const receiptKey = (fp) => `${RECEIPT_PREFIX}${fp}`;
// Inverted time, so that a store that lists keys in order lists the newest run first. The
// order is never relied on: records are sorted here (see newestFirst).
const runKey = (target, at, fp) => `${runPrefix(target)}${String(INVERT_FROM - Date.parse(at)).padStart(13, '0')}:${fp.slice(0, 16)}`;

// Newest first. Each record carries `seq`, one more than the highest its writer saw, so the
// order is the order of writing even when two runs share a millisecond or a clock steps
// back. Time and key only break a tie between two writers that ran at once.
const seqOf = (v) => (Number.isInteger(v?.seq) ? v.seq : 0);
const newestFirst = (a, b) =>
  seqOf(b.value) - seqOf(a.value) || (a.value.at < b.value.at ? 1 : a.value.at > b.value.at ? -1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
const isRun = (v) => v !== null && typeof v === 'object' && typeof v.at === 'string' && typeof v.fingerprint === 'string';

/**
 * A target's run records, newest first, as `{ key, value }`. Filtered on the exact target
 * inside each record: `keyPart` can give two targets the same key prefix. Throws when the
 * store cannot be read or holds more than the read cap.
 */
async function readRuns(target) {
  const { entries, complete } = await queryEntries(runPrefix(target), READ_PAGES);
  if (!complete) throw new Error('gate history is larger than the read cap');
  return entries.filter((e) => isRun(e.value) && e.value.target === target).sort(newestFirst);
}

/** Delete unpinned records past the newest 50, each with its index key. Never the record just written. */
async function prune(entries, keepKey) {
  const old = entries.slice(MAX_RUNS_PER_TARGET).filter((e) => e.value.pinned !== true && e.key !== keepKey);
  const keys = [];
  for (const e of old) {
    keys.push(e.key);
    // The index key is removed only when the record's key and fingerprint agree.
    if (FINGERPRINT.test(e.value.fingerprint) && e.key.endsWith(`:${e.value.fingerprint.slice(0, 16)}`)) keys.push(receiptKey(e.value.fingerprint));
  }
  for (let i = 0; i < keys.length; i += DELETE_BATCH) {
    await kvs.batchDelete(keys.slice(i, i + DELETE_BATCH).map((key) => ({ key })));
  }
}

/** The policy fingerprint, or null if it cannot be computed. Needs no storage. */
export function safePolicyHash(policy) {
  try {
    return policyHash(policy);
  } catch {
    return null;
  }
}

/**
 * Record a gate run if its state is new, and return its receipt.
 *
 * `result` is the engine's result and is only read. `input` is what the engine was given.
 * Returns `{ receipt, stateSince, policyHash, warning }`. Never throws: on any failure the
 * receipt is null and `warning` says the run was not recorded.
 */
export async function recordRun({ result, scope, input, via }) {
  const hash = safePolicyHash(result?.policy);
  const notRecorded = { receipt: null, stateSince: null, policyHash: hash, warning: NOT_RECORDED };
  try {
    if (!VIA.includes(via)) return notRecorded;
    const run = describeRun(result, { scope, input });
    const existing = await readRuns(run.target);

    // Same state as the newest record: that record's receipt stands. The record is checked
    // against its own fingerprint first, so a damaged record is replaced, not quoted.
    const newest = existing[0]?.value;
    if (newest && newest.stateHash === run.stateHash && FINGERPRINT.test(newest.fingerprint) && fingerprint(newest) === newest.fingerprint) {
      return { receipt: newest.fingerprint, stateSince: newest.at, policyHash: hash, warning: null };
    }

    const { inputs, ...rest } = run;
    const keepInputs = Buffer.byteLength(JSON.stringify(inputs), 'utf8') < MAX_INPUT_BYTES;
    const seq = existing.reduce((max, e) => Math.max(max, seqOf(e.value)), 0) + 1;
    const record = { ...rest, via, seq, inputs: keepInputs ? inputs : null, ...(keepInputs ? {} : { inputsOmitted: true }), pinned: false };
    const key = runKey(record.target, record.at, record.fingerprint);
    // The same run written twice lands on the same key. A pin on it is kept.
    if (existing.some((e) => e.key === key && e.value.pinned === true)) record.pinned = true;
    // One transaction: the record and its index key are stored together or not at all.
    await kvs
      .transact()
      .set(key, record)
      .set(receiptKey(record.fingerprint), { target: record.target, runKey: key, at: record.at })
      .execute();

    try {
      await prune([{ key, value: record }, ...existing].sort(newestFirst), key);
    } catch (e) {
      // The run is stored and its receipt is good. The next write prunes again.
      console.warn('gate history prune failed', e?.name);
    }
    return { receipt: record.fingerprint, stateSince: record.at, policyHash: hash, warning: null };
  } catch (e) {
    console.warn('gate history failed', e?.name);
    return notRecorded;
  }
}

/**
 * Keep a record for good: it is cited by an override's audit comment. True only when the
 * record for this receipt and target is stored and marked. Never throws.
 */
export async function pinRun(target, receipt) {
  try {
    if (typeof receipt !== 'string' || !FINGERPRINT.test(receipt)) return false;
    const index = await kvs.get(receiptKey(receipt));
    if (!index || index.target !== target || typeof index.runKey !== 'string') return false;
    const run = await kvs.get(index.runKey);
    if (!isRun(run) || run.target !== target || run.fingerprint !== receipt) return false;
    if (run.pinned !== true) await kvs.set(index.runKey, { ...run, pinned: true });
    return true;
  } catch (e) {
    console.warn('gate history pin failed', e?.name);
    return false;
  }
}

const shown = (r) => ({
  at: r.at,
  via: r.via,
  verdict: r.verdict,
  rawVerdict: r.rawVerdict,
  verdictLabel: r.verdictLabel,
  score: r.score,
  rules: r.rules,
  overridden: Boolean(r.overrideId),
  policyHash: r.policyHash,
  receipt: r.fingerprint,
});

/**
 * A target's state changes, newest first, and what changed between the two newest. For
 * callers that have already shown the viewer may see the target. Throws when the store
 * cannot be read: the caller reports that history is not available.
 */
export async function loadHistory(target) {
  const runs = (await readRuns(target)).slice(0, MAX_RUNS_PER_TARGET).map((e) => e.value);
  return { runs: runs.map(shown), changes: runs.length > 0 ? diffRuns(runs[1], runs[0]) : null, kept: MAX_RUNS_PER_TARGET };
}

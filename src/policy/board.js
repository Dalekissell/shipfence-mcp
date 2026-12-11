// The release board: which versions it lists, what it returns for each one, and what the
// page shows. Pure: no Forge imports, no clock. Nothing here feeds back into a verdict.
//
// A board row carries counts, keys and rule messages only. It never carries an issue summary
// or a Confluence page title, so the board needs no per-issue visibility check: everything in
// a row may be shown to anyone who can browse the project.

import { CODE, KIND, STATUS, releaseName } from './engine.js';
import { isVersionId } from './inputs.js';
import { redactForCaller } from './redact.js';
import { cardRules, countdown, overrideAction, ruleKind, topReason, verdictView } from './panel.js';

/** The board lists at most this many versions. More than this is said on the page. */
export const MAX_VERSIONS = 15;
/** Version gates run this many at a time. */
export const CONCURRENCY = 5;

export const ROW_ERROR = 'The gate could not run. Re-run all gates to try again.';
export const BOARD_OVERRIDE_NOTE = 'To record an override, open the release issue and use the ShipFence panel.';

const RELEASE_DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The versions the board gates, from Jira's list of a project's versions: unreleased and
 * unarchived, sorted by release date (no date last), then name, then id, and cut to the
 * first 15. `total` counts every unreleased version, so the page can say what was left out.
 *
 * A version whose id is not a number is kept with `id: null`. It cannot be searched, and its
 * row says so. Dropping it would hide a release.
 */
export function selectVersions(raw, max = MAX_VERSIONS) {
  const open = (Array.isArray(raw) ? raw : [])
    .filter((v) => v !== null && typeof v === 'object' && v.released !== true && v.archived !== true)
    .map((v) => ({
      id: isVersionId(v.id) ? String(v.id) : null,
      name: releaseName(v.name),
      releaseDate: typeof v.releaseDate === 'string' && RELEASE_DATE.test(v.releaseDate) ? v.releaseDate : null,
      overdue: v.overdue === true,
    }))
    .sort(
      (a, b) =>
        (a.releaseDate === null) - (b.releaseDate === null) ||
        byCodeUnit(a.releaseDate ?? '', b.releaseDate ?? '') ||
        byCodeUnit(a.name, b.name) ||
        byCodeUnit(a.id ?? '', b.id ?? ''),
    );
  return { versions: open.slice(0, max), total: open.length, truncated: open.length > max };
}

// ---------------------------------------------------------------------------
// What a row returns
// ---------------------------------------------------------------------------
/**
 * One gate result as the board returns it. Built field by field, so nothing is returned
 * unless it is named here.
 *
 * Evidence keeps its safe label: the issue key, "Runbook page (2 day(s) old)", or a change
 * freeze window's name (policy, which every caller may read). An issue keeps its link, which
 * holds the key only. A page's link is left out: Confluence puts the page title in it.
 *
 * `canOverride` is always false here. An override is recorded on an issue, never on a
 * release or a project, so no screen may offer to record one on a row. `overridable` is the
 * engine's own answer to "could these failures be covered by an override at all": it only
 * decides which sentence the row's detail shows (boardOverrideNote).
 */
export function boardGate(result) {
  const shown = redactForCaller(result, { visibleIds: new Set(), targetVisible: false });
  return {
    verdict: shown.verdict,
    verdictLabel: shown.verdictLabel,
    rawVerdict: shown.rawVerdict,
    score: shown.score,
    rules: shown.rules.map((r) => ({
      rule: r.rule,
      status: r.status,
      code: r.code,
      message: r.message,
      ...(typeof r.source === 'string' ? { source: r.source } : {}),
      ...(typeof r.error === 'string' ? { error: r.error } : {}),
      evidence: r.evidence.map((e) => ({ kind: e.kind, id: e.id, label: e.label, url: e.kind === KIND.ISSUE ? e.url : null })),
    })),
    warnings: shown.warnings.map((w) => ({ rule: w.rule, message: w.message })),
    override: shown.override ? { id: shown.override.id, approver: shown.override.approver, reason: null, recordedBy: null, createdAt: shown.override.createdAt, expiresAt: shown.override.expiresAt } : null,
    canOverride: false,
    overridable: result.canOverride === true,
    viewer: { canOverride: false },
    target: shown.target,
    scope: shown.scope,
    evaluatedAt: shown.evaluatedAt,
    receipt: shown.receipt ?? null,
    stateSince: shown.stateSince ?? null,
    policyHash: shown.policyHash ?? null,
    evidenceRedacted: true,
    // The board shows keys by design, so the panel's "issues you cannot open" notice is not for it.
    issueTextRedacted: false,
  };
}

/**
 * The board resolver's answer, from what `runGatesForReleases` returned. A row whose gate
 * could not run keeps its place with `gate: null` and an error: the page shows it as blocked.
 */
export function boardResponse(board) {
  return {
    projectKey: board.projectKey,
    checkedAt: board.checkedAt,
    releasesUrl: board.releasesUrl ?? null,
    versions: { shown: board.versions.shown, total: board.versions.total, truncated: board.versions.truncated === true, max: MAX_VERSIONS },
    rows: board.rows.map((row) => ({
      key: row.key,
      kind: row.kind,
      name: row.version ? row.version.name : null,
      versionId: row.version ? row.version.id : null,
      releaseDate: row.version ? row.version.releaseDate : null,
      overdue: row.version ? row.version.overdue === true : false,
      url: row.version ? (row.version.url ?? null) : null,
      gate: row.gate ? boardGate(row.gate) : null,
      error: row.gate ? null : ROW_ERROR,
    })),
  };
}

// ---------------------------------------------------------------------------
// What the page shows
// ---------------------------------------------------------------------------
const isUnverified = (gate) => {
  const first = cardRules(gate)[0];
  return Boolean(first) && first.code === CODE.SOURCE_UNAVAILABLE && first.status === STATUS.BLOCK;
};

/** The name shown for a row. A version with no readable name is shown by its id. */
export function rowName(row, projectKey) {
  if (row.kind === 'project') return `All open work in ${projectKey}`;
  if (row.name) return row.name;
  return row.versionId ? `Version ${row.versionId} (no readable name)` : 'Version with no readable name';
}

/**
 * One row as the table and the summary read it. A row with no gate is blocked: no answer is
 * never shown as a pass. `rank` sorts worst first: could not verify or could not run, then
 * blocked, warn, overridden, clear.
 */
export function rowView(row, now) {
  if (!row.gate) {
    return { view: verdictView({ verdict: STATUS.BLOCK }), unverified: true, failed: true, rank: 0, score: null, reason: row.error || ROW_ERROR, failing: null };
  }
  const gate = row.gate;
  const view = verdictView({ verdict: gate.verdict, overridden: Boolean(gate.override) });
  const unverified = view.key === 'blocked' && isUnverified(gate);
  const rank = unverified ? 0 : { blocked: 1, warn: 2, overridden: 3, clear: 4 }[view.key];
  return {
    view,
    unverified,
    failed: false,
    rank,
    score: gate.score,
    reason: topReason(gate, now),
    failing: (gate.rules || []).filter((r) => r.status === STATUS.BLOCK).length,
  };
}

/** Version rows worst first, in the order given within a rank. The project row is always last. */
export function sortRows(rows, now) {
  const versions = (rows || []).filter((r) => r.kind === 'version');
  const rest = (rows || []).filter((r) => r.kind !== 'version');
  const ranked = versions.map((r, i) => ({ r, i, rank: rowView(r, now).rank })).sort((a, b) => a.rank - b.rank || a.i - b.i);
  return [...ranked.map(({ r }) => r), ...rest];
}

/** How many versions are blocked, warn or clear, and how many of the blocked could not be verified. */
export function summaryCounts(rows, now) {
  const counts = { blocked: 0, warn: 0, clear: 0, overridden: 0, unverified: 0, versions: 0 };
  for (const row of rows || []) {
    if (row.kind !== 'version') continue;
    const v = rowView(row, now);
    counts.versions += 1;
    if (v.view.key === 'blocked') counts.blocked += 1;
    else if (v.view.key === 'warn') counts.warn += 1;
    else counts.clear += 1;
    if (v.view.key === 'overridden') counts.overridden += 1;
    // A row that could not run reads "Blocked" in the table, so it is counted as that and nothing else.
    if (v.unverified && !v.failed) counts.unverified += 1;
  }
  return counts;
}

/**
 * The next release to ship: the first version, in release date order, that has a date and is
 * not overdue. With no such version, the first that is not overdue. Only when every version
 * is overdue is an overdue one shown. With no versions, none.
 */
export function spotlight(rows) {
  const versions = (rows || []).filter((r) => r.kind === 'version');
  return versions.find((r) => r.releaseDate && !r.overdue) || versions.find((r) => !r.overdue) || versions[0] || null;
}

/**
 * The end times of the overrides on the board that have run out, sorted. While this list is
 * the same, nothing new has ended. The page reloads the board once each time it changes to
 * a list that is not empty, because a row whose override has ended is no longer covered.
 */
export function endedOverrides(rows, now) {
  return (rows || [])
    .map((r) => r.gate && r.gate.override)
    .filter((o) => o && countdown(o, now).ended)
    .map((o) => String(o.expiresAt))
    .sort();
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "12 Dec 2026" from "2026-12-12". The date is Jira's own and is not converted. */
export function dateLabel(releaseDate) {
  if (typeof releaseDate !== 'string' || !RELEASE_DATE.test(releaseDate)) return '';
  const [y, m, d] = releaseDate.split('-');
  return `${Number(d)} ${MONTHS[Number(m) - 1]} ${y}`;
}

/** The Due cell: `{ kind: 'none' | 'overdue' | 'date', text }`. The project row has no date. */
export function dueView(row) {
  if (row.kind !== 'version') return { kind: 'none', text: '' };
  if (!row.releaseDate) return { kind: 'none', text: 'No date' };
  return { kind: row.overdue ? 'overdue' : 'date', text: dateLabel(row.releaseDate) };
}

/** The heading over the spotlight. */
export function spotlightTitle(row, projectKey) {
  const name = rowName(row, projectKey);
  if (!row.releaseDate) return `Next to ship: ${name}, no release date`;
  return row.overdue ? `Next to ship: ${name}, overdue since ${dateLabel(row.releaseDate)}` : `Next to ship: ${name}, due ${dateLabel(row.releaseDate)}`;
}

/** Said when there are more unreleased versions than the board checks, or null. */
export function truncationNote(versions) {
  if (!versions || versions.truncated !== true) return null;
  return `Showing the first ${versions.shown} of ${versions.total} unreleased versions, by release date. The others were not checked. Release or archive old versions to bring the rest onto the board.`;
}

/**
 * Why a row has no receipt, in the words the run itself gave, for the foot of the detail.
 * Undefined when the row has a receipt, or gave no reason: the detail then says its own line.
 */
export function noReceiptNote(gate) {
  if (!gate || gate.receipt) return undefined;
  const said = (gate.warnings || []).find((w) => w.rule === 'HISTORY')?.message;
  return typeof said === 'string' && said !== '' ? `${said} The verdict is not affected.` : undefined;
}

/**
 * The line under a blocked row about overrides, or null. The engine's own reason comes
 * first, in the words the issue panel uses: overrides are off, or a source could not be
 * read, or a stored policy value is not valid. Where to record an override is said only when
 * the engine says these failures could be covered by one. A block that no override can
 * cover never sends the reader off to record one.
 */
export function boardOverrideNote(gate) {
  if (!gate || gate.verdict !== STATUS.BLOCK) return null;
  const parts = [overrideAction(gate).note, gate.overridable === true ? BOARD_OVERRIDE_NOTE : null].filter((part) => typeof part === 'string' && part !== '');
  return parts.length > 0 ? parts.join(' ') : null;
}

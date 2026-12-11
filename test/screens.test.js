// Renders the release board and the admin page's setup check offline, with stand-ins for the
// UI Kit components (test/fixtures/ui-harness.js). The screens' own code runs for real: every
// state is rendered and buttons are clicked. The rows shown are real engine results, passed
// through the same projection the board resolver uses.
import { test, describe, mock, after, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import { evaluateGate } from '../src/policy/engine.js';
import { normalizePolicy, DEFAULT_POLICY } from '../src/policy/defaults.js';
import { boardResponse, BOARD_OVERRIDE_NOTE, ROW_ERROR } from '../src/policy/board.js';
import { healthRows, healthSummary } from '../src/policy/health.js';
import { act, all, build, buildBridge, buildUiKit, button, cleanup, click, headings, mountEntry, reactUrl, readSrc, settle, srcUrl, text, textOf, unmountAll } from './fixtures/ui-harness.js';

after(cleanup);

const uiKit = buildUiKit([readSrc('frontend/gate-detail.jsx'), readSrc('frontend/board.jsx'), readSrc('frontend/admin.jsx')]);
const bridge = buildBridge();
const panelUrl = srcUrl('policy/panel.js');
const detailUrl = build('gate-detail.mjs', readSrc('frontend/gate-detail.jsx'), { react: reactUrl, '@forge/react': uiKit, '../policy/panel.js': panelUrl });
const boardUrl = build('board.mjs', readSrc('frontend/board.jsx'), {
  react: reactUrl,
  '@forge/react': uiKit,
  '@forge/bridge': bridge,
  './gate-detail.jsx': detailUrl,
  '../policy/panel.js': panelUrl,
  '../policy/board.js': srcUrl('policy/board.js'),
});
const adminUrl = build('admin.mjs', readSrc('frontend/admin.jsx'), {
  react: reactUrl,
  '@forge/react': uiKit,
  '@forge/bridge': bridge,
  '../policy/defaults.js': srcUrl('policy/defaults.js'),
  '../policy/admin.js': srcUrl('policy/admin.js'),
  '../policy/presets.js': srcUrl('policy/presets.js'),
  '../policy/panel.js': panelUrl,
});

const T0 = Date.parse('2026-12-10T12:00:00.000Z');
const at = (minutes) => new Date(T0 + minutes * 60000).toISOString();

// The clock is fixed and only moves when a test moves it.
beforeEach(() => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: T0 });
});
afterEach(async () => {
  await unmountAll();
  mock.timers.reset();
});

// ---------------------------------------------------------------------------
// Board data
// ---------------------------------------------------------------------------
const DOC = { id: '9001', title: 'Payments rollback runbook', lastUpdated: at(-60 * 48), url: 'https://x/wiki/spaces/OPS/pages/9001/Payments+rollback+runbook' };
const blocker = (n, release) => ({ key: `SHIP-${n}`, summary: 'SQL injection in refund endpoint', priority: 'Highest', labels: [], fixVersions: [release], statusCategory: 'new', url: `https://x/browse/SHIP-${n}` });
const gateFor = (name, over = {}) => ({
  ...evaluateGate({ target: name ? `release:SHIP:${name}` : 'project:SHIP', releaseTag: name, now: at(0), issues: [], incidents: [], docs: [DOC], overrides: [], sources: {}, ...over }),
  scope: { projectKey: 'SHIP', issueKey: null, releaseTag: name, serviceName: null },
  receipt: 'ab'.repeat(32),
  stateSince: at(-30),
  policyHash: 'cd'.repeat(32),
});
const versionRow = (id, name, gate, over = {}) => ({
  key: `version:${id}`,
  kind: 'version',
  version: { id: String(id), name, releaseDate: null, overdue: false, url: `https://x/projects/SHIP/versions/${id}`, ...over },
  gate,
});
const projectRow = (over = {}) => ({ key: 'project', kind: 'project', version: null, gate: gateFor(null, over) });
const boardOf = (rows, versions = {}) =>
  boardResponse({
    projectKey: 'SHIP',
    checkedAt: at(0),
    releasesUrl: 'https://x/projects/SHIP?selectedItem=releases',
    versions: { shown: rows.filter((r) => r.kind === 'version').length, total: rows.filter((r) => r.kind === 'version').length, truncated: false, ...versions },
    rows,
  });
const STALE = { ...DOC, lastUpdated: at(-60 * 24 * 45) };
const THREE = () =>
  boardOf([
    versionRow(1, 'v2.3.9', gateFor('v2.3.9'), { releaseDate: '2026-12-01', overdue: true }),
    versionRow(2, 'v2.4.0', gateFor('v2.4.0', { issues: [blocker(7, 'v2.4.0'), blocker(8, 'v2.4.0')] }), { releaseDate: '2026-12-12' }),
    versionRow(3, 'v2.5.0', gateFor('v2.5.0', { docs: [STALE] })),
    projectRow({ issues: [blocker(7, 'v2.4.0'), blocker(8, 'v2.4.0')] }),
  ]);
const ok = (data) => ({ ok: true, data });
const rowsOf = (r) => all(r, 'Row');
const cell = (rowNode, key) => rowNode.findAll((n) => n.type === 'Cell' && n.props.cellKey === key)[0];
const viewChecks = (r, rowKey) => rowsOf(r).find((n) => n.props.rowKey === rowKey).findAll((n) => n.type === 'Button')[0];
const modal = (r) => all(r, 'Modal')[0];

describe('release board', () => {
  test('while it loads: the heading, a loading table and nothing that looks like a verdict', async () => {
    let finish;
    const { r, calls } = await mountEntry(boardUrl, { listGates: () => new Promise((resolve) => (finish = resolve)) });
    assert.deepEqual(calls, [['listGates', undefined]]);
    assert.deepEqual(headings(r, 'h1'), ['Release gates']);
    assert.match(text(r), /Checking every unreleased version\./);
    assert.equal(all(r, 'DynamicTable')[0].props.isLoading, true);
    assert.equal(rowsOf(r).length, 0);
    assert.equal(button(r, 'Re-run all gates').length, 0);
    assert.doesNotMatch(text(r), /CLEAR|BLOCKED|WARN/);
    await act(async () => finish(ok(THREE())));
    assert.equal(rowsOf(r).length, 4);
  });

  test('it asks once when it opens and sends nothing: the app takes the project from the page', async () => {
    const { calls } = await mountEntry(boardUrl, { listGates: ok(THREE()) });
    assert.deepEqual(calls, [['listGates', undefined]]);
  });

  test('the summary counts versions by verdict, not the project row', async () => {
    const { r } = await mountEntry(boardUrl, { listGates: ok(THREE()) });
    const summary = all(r, 'Inline').find((n) => /^Blocked 1 Warn 1 Clear 1$/.test(textOf(n)));
    assert.ok(summary, text(r));
    assert.deepEqual(all(r, 'Badge').slice(0, 3).map(textOf), ['1', '1', '1']);
  });

  test('the next release to ship is shown first, with the same slab the issue panel uses, one level down', async () => {
    const { r } = await mountEntry(boardUrl, { listGates: ok(THREE()) });
    assert.deepEqual(headings(r, 'h1'), ['Release gates']);
    assert.deepEqual(headings(r, 'h2'), ['Next to ship: v2.4.0, due 12 Dec 2026']);
    assert.deepEqual(headings(r, 'h3'), ['BLOCKED']);
    assert.match(text(r), /BLOCKED BLOCKED 60 \/100 1 failing, no warnings 2 open blocker issues; policy allows 0\. Score 60 out of 100/);
    assert.equal(all(r, 'Box')[0].props.backgroundColor, 'color.background.danger.bold');
    assert.deepEqual(rowsOf(r).filter((n) => n.props.isHighlighted).map((n) => n.props.rowKey), ['version:2']);
  });

  test('the table lists versions worst first, then all open work in the project', async () => {
    const { r } = await mountEntry(boardUrl, { listGates: ok(THREE()) });
    assert.deepEqual(all(r, 'HeadCell').map(textOf), ['Release', 'Due', 'Verdict', 'Score', 'Main reason', 'Failing', '']);
    assert.deepEqual(rowsOf(r).map((n) => n.findAll((c) => c.type === 'Cell').map(textOf)), [
      ['v2.4.0', '12 Dec 2026', 'Blocked', '60', '2 open blocker issues; policy allows 0.', '1', 'View checks'],
      ['v2.5.0', 'No date', 'Warn', '85', 'Freshest runbook is stale: 45 days old, limit 30 days.', '0', 'View checks'],
      ['v2.3.9', 'Overdue 1 Dec 2026', 'Clear', '100', 'All checks that ran passed. 1 not checked.', '0', 'View checks'],
      ['All open work in SHIP', '', 'Blocked', '60', '2 open blocker issues; policy allows 0.', '1', 'View checks'],
    ]);
    const link = cell(rowsOf(r)[0], 'release').findAll((n) => n.type === 'Link')[0];
    assert.deepEqual([link.props.href, link.props.openNewTab], ['https://x/projects/SHIP/versions/2', true]);
    assert.equal(cell(rowsOf(r)[0], 'failing').findAll((n) => n.type === 'Badge')[0].props.appearance, 'removed');
    assert.equal(cell(rowsOf(r)[2], 'failing').findAll((n) => n.type === 'Badge')[0].props.appearance, 'default');
    // The status is in words in every verdict cell; the icon beside it is decoration.
    for (const n of rowsOf(r)) assert.equal(cell(n, 'verdict').findAll((c) => c.type === 'Icon')[0].props.label, '');
  });

  test('the page says the rows are keys only, where overrides are recorded, and when it was checked, with the exact time in the text', async () => {
    const { r } = await mountEntry(boardUrl, { listGates: ok(THREE()) });
    assert.match(text(r), /Fixed rules, no AI in the verdict\. Results are from just now \(12:00 UTC\)\./);
    assert.match(text(r), /Rows show issue keys only\. Overrides are recorded on an issue, in its Janus panel\./);
    assert.ok(!text(r).includes('A row has no override'));
    // No time on the board is behind a hover.
    assert.equal(all(r, 'Tooltip').length, 0);
    assert.ok(!text(r).includes('SQL injection'));
    assert.ok(!text(r).includes('Payments'));
  });

  test('View checks opens the release in the panel body, read-only: no re-run, no override, no history', async () => {
    const { r, calls } = await mountEntry(boardUrl, { listGates: ok(THREE()) });
    assert.equal(all(r, 'Modal').length, 0);
    await click(viewChecks(r, 'version:2'));
    const m = modal(r);
    assert.equal(textOf(m.findAll((n) => n.type === 'ModalTitle')[0]), 'v2.4.0: release gate');
    assert.equal(m.props.width, 'large');
    const body = textOf(m);
    assert.match(body, /BLOCKED BLOCKED 60 \/100/);
    assert.match(body, /Checked: SHIP, release v2\.4\.0, any service/);
    assert.match(body, /No open blockers Blocked 2 open blocker issues; policy allows 0\. SHIP-7 SHIP-8/);
    assert.match(body, /Runbook page \(2 days old\)/);
    assert.ok(body.includes(BOARD_OVERRIDE_NOTE));
    // The receipt is shown as the issue panel's footer shows it: the fingerprint of the stored gate record.
    const receipt = m.findAll((n) => n.type === 'Textfield');
    assert.equal(receipt.length, 1);
    assert.deepEqual([receipt[0].props.value, receipt[0].props.isReadOnly], ['ab'.repeat(32), true]);
    assert.match(body, /Verdict receipt Fingerprint of the stored gate record: this verdict, its evidence and the policy\./);
    assert.match(body, /This state since 30 min ago\. Policy cdcdcdcdcdcd\./);
    assert.ok(!/verifiable|No receipt/.test(body));
    assert.ok(!body.includes('SQL injection') && !body.includes('Payments'));
    assert.ok(!body.includes('issues you cannot open'));
    for (const label of ['Record override', 'Re-run gate']) assert.equal(m.findAll((n) => (n.type === 'Button' || n.type === 'LoadingButton') && textOf(n) === label).length, 0, label);
    assert.equal(m.findAll((n) => n.type === 'Tabs').length, 0);
    // The dialog's title is its first heading: the verdict is the second level and each rule card the third.
    assert.deepEqual(m.findAll((n) => n.type === 'Heading' && n.props.size === 'large' && n.props.as === 'h2').map(textOf), ['BLOCKED']);
    assert.deepEqual(m.findAll((n) => n.type === 'Heading' && n.props.as === 'h3').map(textOf), ['No open blockers', 'No active incidents', 'Rollback runbook fresh', 'No change freeze', 'Release scope complete']);
    const open = m.findAll((n) => n.type === 'LinkButton')[0];
    assert.deepEqual([textOf(open), open.props.href], ['Open version in Jira', 'https://x/projects/SHIP/versions/2']);
    await click(m.findAll((n) => n.type === 'Button' && textOf(n) === 'Close')[0]);
    assert.equal(all(r, 'Modal').length, 0);
    assert.equal(calls.length, 1, 'opening a row reads nothing');
  });

  test('a row that was not recorded has no receipt field and says why, in the words the run gave', async () => {
    const unrecorded = (note) => ({ ...gateFor('v1'), receipt: null, stateSince: null, warnings: note ? [{ rule: 'HISTORY', message: note }] : [] });
    const data = boardOf([versionRow(1, 'v1', unrecorded('This run was not recorded.')), versionRow(2, 'v2', unrecorded(null)), projectRow()]);
    const { r } = await mountEntry(boardUrl, { listGates: ok(data) });
    await click(viewChecks(r, 'version:1'));
    assert.equal(modal(r).findAll((n) => n.type === 'Textfield').length, 0);
    assert.match(textOf(modal(r)), /This run was not recorded\. The verdict is not affected\./);
    assert.match(textOf(modal(r)), /CLEAR TO SHIP/);
    await act(async () => modal(r).props.onClose());
    await click(viewChecks(r, 'version:2'));
    assert.match(textOf(modal(r)), /No receipt: this run was not recorded\. The verdict is not affected\./);
  });

  test('a row that is not blocked says nothing about overrides; the project row has no version link', async () => {
    const { r } = await mountEntry(boardUrl, { listGates: ok(THREE()) });
    await click(viewChecks(r, 'version:1'));
    assert.ok(!textOf(modal(r)).includes('cannot be overridden'));
    assert.match(textOf(modal(r)), /CLEAR TO SHIP/);
    await act(async () => modal(r).props.onClose());
    await click(viewChecks(r, 'project'));
    assert.equal(textOf(modal(r).findAll((n) => n.type === 'ModalTitle')[0]), 'All open work in SHIP: gate');
    assert.match(textOf(modal(r)), /Checked: SHIP, all open issues in the project, any service/);
    assert.equal(modal(r).findAll((n) => n.type === 'LinkButton').length, 0);
  });

  test('a row whose gate could not run is drawn as blocked, in the table, the spotlight and the detail', async () => {
    const data = boardOf([versionRow(1, 'v1', null, { releaseDate: '2026-12-12' }), versionRow(2, 'v2', gateFor('v2')), projectRow()]);
    const { r } = await mountEntry(boardUrl, { listGates: ok(data) });
    assert.deepEqual(rowsOf(r)[0].findAll((c) => c.type === 'Cell').map(textOf), ['v1', '12 Dec 2026', 'Blocked', 'No score', ROW_ERROR, 'Not known', 'View checks']);
    assert.deepEqual(headings(r, 'h3'), ['BLOCKED']);
    // The count says what the row says: blocked. "Could not verify" is not counted for a row that reads "Blocked".
    assert.match(text(r), /Blocked 1 Warn 0 Clear 1 Next to ship/);
    assert.ok(!text(r).includes('Could not verify'));
    await click(viewChecks(r, 'version:1'));
    assert.match(textOf(modal(r)), /BLOCKED BLOCKED The gate could not run The gate could not run\. Re-run all gates to try again\./);
    assert.doesNotMatch(textOf(modal(r)), /CLEAR TO SHIP|\/100/);
  });

  test('a release whose source could not be read says "Could not verify", apart from a plain block', async () => {
    const data = boardOf([versionRow(1, 'v1', gateFor('v1', { sources: { jira: { ok: false, error: 'Jira search returned HTTP 503' } } })), projectRow()]);
    const { r } = await mountEntry(boardUrl, { listGates: ok(data) });
    const verdict = cell(rowsOf(r)[0], 'verdict');
    assert.equal(textOf(verdict), 'Could not verify');
    assert.equal(verdict.findAll((n) => n.type === 'Icon')[0].props.glyph, 'question-circle');
    assert.equal(verdict.findAll((n) => n.type === 'Lozenge')[0].props.isBold, undefined);
    assert.match(textOf(cell(rowsOf(r)[0], 'reason')), /^Could not verify Jira issues\. The release is blocked until Janus can read it\.$/);
  });

  test('no unreleased versions: an empty state with a way to Releases, and the project gate under it', async () => {
    const { r } = await mountEntry(boardUrl, { listGates: ok(boardOf([projectRow()])) });
    const empty = all(r, 'EmptyState')[0];
    assert.equal(empty.props.header, 'No unreleased versions');
    assert.equal(empty.props.headingLevel, 2, 'under the page heading, not two levels down');
    assert.match(textOf(empty), /Create a version in Releases, then come back here\. Or open any issue and use the Janus release gate panel\./);
    const link = empty.findAll((n) => n.type === 'LinkButton')[0];
    assert.deepEqual([textOf(link), link.props.href], ['Open Releases', 'https://x/projects/SHIP?selectedItem=releases']);
    assert.deepEqual(headings(r, 'h2'), []);
    assert.equal(all(r, 'Badge').length, 1, 'no summary row, only the project row');
    assert.deepEqual(rowsOf(r).map((n) => n.props.rowKey), ['project']);
  });

  test('more versions than the board checks: a notice with both numbers', async () => {
    const rows = [versionRow(1, 'v1', gateFor('v1')), projectRow()];
    const { r } = await mountEntry(boardUrl, { listGates: ok(boardOf(rows, { shown: 15, total: 22, truncated: true })) });
    const notice = all(r, 'SectionMessage')[0];
    assert.equal(notice.props.title, 'Not every version is shown');
    // It sits under the summary and the next release and above the table: the page still opens on the state of the project.
    const page = text(r);
    assert.ok(page.indexOf('Next to ship') < page.indexOf('Not every version is shown'));
    assert.ok(page.indexOf('Blocked 0 Warn 0 Clear 1') < page.indexOf('Not every version is shown'));
    assert.ok(page.indexOf('Not every version is shown') < page.indexOf('Unreleased versions, worst verdict first'));
    assert.match(textOf(notice), /Showing the first 15 of 22 unreleased versions, by release date\. The others were not checked\./);
    const none = await mountEntry(boardUrl, { listGates: ok(boardOf(rows)) });
    assert.equal(all(none.r, 'SectionMessage').length, 0);
  });

  test('the board could not load: an error with the reason, no rows, and Try again reads again', async () => {
    const replies = { listGates: { ok: false, code: 'ERROR', error: 'Janus could not load the release gates. Try again.' } };
    const { r, calls } = await mountEntry(boardUrl, replies);
    const message = all(r, 'SectionMessage')[0];
    assert.deepEqual([message.props.appearance, message.props.title], ['error', 'Release gates could not be loaded']);
    assert.match(textOf(message), /Janus could not load the release gates\. Try again\. No release is shown as passing while the gates cannot be read\./);
    assert.equal(all(r, 'DynamicTable').length, 0);
    assert.equal(button(r, 'Re-run all gates').length, 0);
    replies.listGates = ok(THREE());
    await click(button(r, 'Try again')[0]);
    assert.deepEqual(calls, [['listGates', undefined], ['listGates', undefined]]);
    assert.equal(rowsOf(r).length, 4);
    assert.equal(all(r, 'SectionMessage').length, 0);
  });

  test('each failure has its own title: versions unreadable, project unknown', async () => {
    for (const [code, title] of [['VERSIONS_UNAVAILABLE', 'Versions could not be loaded'], ['NO_PROJECT', 'Janus could not identify the project']]) {
      const { r } = await mountEntry(boardUrl, { listGates: { ok: false, code, error: 'The reason.' } });
      assert.equal(all(r, 'SectionMessage')[0].props.title, title);
      assert.equal(rowsOf(r).length, 0);
      await unmountAll();
    }
  });

  test('no permission: a notice, no rows and nothing to retry', async () => {
    const { r } = await mountEntry(boardUrl, { listGates: { ok: false, code: 'FORBIDDEN', error: 'You need Browse projects permission in SHIP to see its release gates.' } });
    const message = all(r, 'SectionMessage')[0];
    assert.deepEqual([message.props.appearance, message.props.title], ['warning', 'You cannot see release gates here']);
    assert.match(textOf(message), /You need Browse projects permission in SHIP/);
    assert.equal(all(r, 'DynamicTable').length, 0);
    assert.equal(all(r, 'LoadingButton').length, 0);
  });

  test('a failed re-run clears the board: old verdicts are not left on screen, and an open detail closes', async () => {
    const replies = { listGates: ok(THREE()) };
    const { r } = await mountEntry(boardUrl, replies);
    await click(viewChecks(r, 'version:1'));
    assert.match(textOf(modal(r)), /CLEAR TO SHIP/);
    replies.listGates = { ok: false, code: 'ERROR', error: 'Janus could not load the release gates. Try again.' };
    await click(button(r, 'Re-run all gates')[0]);
    assert.equal(all(r, 'Modal').length, 0);
    assert.equal(rowsOf(r).length, 0);
    assert.doesNotMatch(text(r), /CLEAR TO SHIP|Clear|100/);
    assert.equal(all(r, 'SectionMessage')[0].props.appearance, 'error');
  });

  test('a bridge that rejects is shown as a failed load, in general words', async () => {
    const { r } = await mountEntry(boardUrl, { listGates: new Error('network: secret detail') });
    assert.match(text(r), /Janus could not reach the app\. Try again\./);
    assert.ok(!text(r).includes('secret detail'));
    assert.equal(rowsOf(r).length, 0);
  });

  test('time passing re-words "Results are from" and reads nothing again', async () => {
    const { r, calls } = await mountEntry(boardUrl, { listGates: ok(THREE()) });
    await act(async () => mock.timers.tick(5 * 60000));
    assert.match(text(r), /Results are from 5 min ago \(12:00 UTC\)\./);
    assert.equal(calls.length, 1);
  });

  // An override on a row: from the engine, through the projection the resolver uses.
  const COVERS = [{ rule: 'NO_OPEN_BLOCKERS', code: 'OPEN_BLOCKERS', ids: ['SHIP-7'] }];
  const overriddenGate = (expiresAt) =>
    gateFor('v2.4.0', {
      issues: [blocker(7, 'v2.4.0')],
      overrides: [{ id: 'o-1', target: 'release:SHIP:v2.4.0', approver: 'Ana Lead', reason: 'CAB approved hotfix', recordedBy: 'acc-ana', createdAt: at(-60), expiresAt, covers: COVERS }],
    });
  const withOverride = (expiresAt) => boardOf([versionRow(2, 'v2.4.0', overriddenGate(expiresAt), { releaseDate: '2026-12-12' }), projectRow()]);
  const afterItEnded = () => boardOf([versionRow(2, 'v2.4.0', gateFor('v2.4.0', { issues: [blocker(7, 'v2.4.0')] }), { releaseDate: '2026-12-12' }), projectRow()]);

  test('when an override ends with the board open, the board is read again, once: the slab, the row and the counts stop saying it is covered', async () => {
    const replies = { listGates: ok(withOverride(at(10))) };
    const { r, calls } = await mountEntry(boardUrl, replies);
    assert.deepEqual(headings(r, 'h3'), ['CLEAR TO SHIP (OVERRIDDEN)']);
    assert.equal(textOf(cell(rowsOf(r)[0], 'verdict')), 'Overridden');
    assert.match(text(r), /Blocked 0 Warn 0 Clear 1 Overridden 1/);
    replies.listGates = ok(afterItEnded());

    // Still running: time passing reads nothing.
    await act(async () => mock.timers.tick(9 * 60000));
    assert.equal(calls.length, 1);
    assert.deepEqual(headings(r, 'h3'), ['CLEAR TO SHIP (OVERRIDDEN)']);

    // It ends. The board is read again and the engine's answer replaces the old one.
    await act(async () => mock.timers.tick(60000));
    await settle();
    assert.equal(calls.length, 2);
    assert.deepEqual(headings(r, 'h3'), ['BLOCKED']);
    assert.equal(textOf(cell(rowsOf(r)[0], 'verdict')), 'Blocked');
    assert.match(text(r), /Blocked 1 Warn 0 Clear 0 Next to ship/);
    assert.ok(!text(r).includes('Overridden') && !text(r).includes('OVERRIDDEN'));

    // Later ticks start nothing more.
    await act(async () => mock.timers.tick(30 * 60000));
    await settle();
    assert.equal(calls.length, 2);
  });

  test('if the app still returns the ended override, the board does not ask again and again', async () => {
    const { r, calls } = await mountEntry(boardUrl, { listGates: ok(withOverride(at(10))) });
    await act(async () => mock.timers.tick(11 * 60000));
    await settle();
    assert.equal(calls.length, 2);
    await act(async () => mock.timers.tick(20 * 60000));
    await settle();
    assert.equal(calls.length, 2, 'once for that override, never once per tick');
    // What is on screen says the override has ended.
    assert.match(text(r), /Override by Ana Lead\. It has ended\./);
  });

  // The two tests above still pass without the ref that remembers which ended override the
  // board has already been read for: while the board stays on screen, the list of ended
  // overrides does not change, so the effect does not run again. The ref is what holds when
  // the board leaves the screen and comes back with the same ended override on it.
  test('an override that has ended starts one read, not one more each time the board comes back still showing it', async () => {
    const stillThere = ok(withOverride(at(2)));
    const replies = { listGates: stillThere };
    const { r, calls } = await mountEntry(boardUrl, replies);
    assert.equal(calls.length, 1);
    assert.deepEqual(headings(r, 'h3'), ['CLEAR TO SHIP (OVERRIDDEN)']);

    // Still running a minute before its end: the clock starts nothing.
    await act(async () => mock.timers.tick(60000));
    await settle();
    assert.equal(calls.length, 1);

    // The clock passes the end: exactly one more read. This one fails, so the board leaves the screen.
    replies.listGates = { ok: false, code: 'ERROR', error: 'Janus could not load the release gates. Try again.' };
    await act(async () => mock.timers.tick(60000));
    await settle();
    assert.deepEqual(calls, [['listGates', undefined], ['listGates', undefined]]);
    assert.equal(rowsOf(r).length, 0);
    assert.equal(all(r, 'SectionMessage')[0].props.title, 'Release gates could not be loaded');

    // Further ticks read nothing.
    await act(async () => mock.timers.tick(60000));
    await settle();
    await act(async () => mock.timers.tick(5 * 60000));
    await settle();
    assert.equal(calls.length, 2);

    // The person tries again and the app still returns the ended override. That is their
    // read, the third. The board does not add a fourth of its own for the same override.
    replies.listGates = stillThere;
    await click(button(r, 'Try again')[0]);
    await settle();
    assert.equal(calls.length, 3, 'the click, and no read started by the board itself');
    assert.match(text(r), /Override by Ana Lead\. It has ended\./);
    await act(async () => mock.timers.tick(60000));
    await settle();
    await act(async () => mock.timers.tick(30 * 60000));
    await settle();
    assert.equal(calls.length, 3);
  });

  test('an override that ends while its detail is open: the detail shows the new answer too', async () => {
    const replies = { listGates: ok(withOverride(at(10))) };
    const { r } = await mountEntry(boardUrl, replies);
    await click(viewChecks(r, 'version:2'));
    assert.match(textOf(modal(r)), /CLEAR TO SHIP \(OVERRIDDEN\)/);
    assert.match(textOf(modal(r)), /Approved by Ana Lead\. Audited override on file\./);
    assert.ok(!textOf(modal(r)).includes('CAB approved'));
    replies.listGates = ok(afterItEnded());
    await act(async () => mock.timers.tick(10 * 60000));
    await settle();
    assert.match(textOf(modal(r)), /BLOCKED BLOCKED 60 \/100/);
    assert.ok(!textOf(modal(r)).includes('OVERRIDDEN'));
  });

  test('a block no override can cover: the detail gives the engine\'s reason and never says to record one', async () => {
    const unverified = gateFor('v1', { issues: [blocker(7, 'v1')], sources: { confluence: { ok: false, error: 'Confluence search returned HTTP 401' } } });
    const off = gateFor('v2', { issues: [blocker(8, 'v2')], policy: { allowOverrides: false } });
    const plain = gateFor('v3', { issues: [blocker(9, 'v3')] });
    const { r } = await mountEntry(boardUrl, { listGates: ok(boardOf([versionRow(1, 'v1', unverified), versionRow(2, 'v2', off), versionRow(3, 'v3', plain), projectRow()])) });
    await click(viewChecks(r, 'version:1'));
    assert.match(textOf(modal(r)), /No override can cover this\./);
    assert.match(textOf(modal(r)), /A source could not be read\. Overrides never cover that\./);
    assert.ok(!/record an override|release issue/i.test(textOf(modal(r))));
    await act(async () => modal(r).props.onClose());
    await click(viewChecks(r, 'version:2'));
    assert.match(textOf(modal(r)), /Overrides disabled by policy\./);
    assert.ok(!/record an override|release issue/i.test(textOf(modal(r))));
    await act(async () => modal(r).props.onClose());
    // Only a block an override could cover says where one is recorded.
    await click(viewChecks(r, 'version:3'));
    assert.ok(textOf(modal(r)).includes(BOARD_OVERRIDE_NOTE));
    assert.equal(BOARD_OVERRIDE_NOTE, 'To record an override, open the release issue and use the Janus panel.');
  });

  test('the board could not be read in time: an error with the reason and a way to try again', async () => {
    const { r } = await mountEntry(boardUrl, { listGates: { ok: false, code: 'BOARD_TIMEOUT', error: 'Janus could not load the release gates in time. Try again.' } });
    const message = all(r, 'SectionMessage')[0];
    assert.deepEqual([message.props.appearance, message.props.title], ['error', 'Release gates could not be loaded']);
    assert.match(textOf(message), /could not load the release gates in time/);
    assert.equal(button(r, 'Try again').length, 1);
    assert.equal(rowsOf(r).length, 0);
  });
});

// ---------------------------------------------------------------------------
// Admin page: setup check
// ---------------------------------------------------------------------------
const POLICY = normalizePolicy({}).policy;
const policyState = (over = {}) => ({ policy: POLICY, invalid: [], blocking: [], defaults: DEFAULT_POLICY, policyHash: 'ab'.repeat(32), history: [], ...over });
const PROBES = {
  jiraSearch: { ok: true },
  runbooks: { ok: true, pages: [{ lastUpdated: at(-60 * 48) }] },
  incidents: { ok: true, notApplicable: false, typeNames: ['[System] Incident'] },
  permissionLookup: { tested: true, ok: true, found: true, projectKey: 'SHIP' },
  storage: { ok: true },
  policy: { ok: true, invalid: [], blocking: [], policyHash: 'ab'.repeat(32) },
};
const health = (over = {}) => {
  const rows = healthRows({ ...PROBES, ...over }, { policy: POLICY, now: at(0) });
  return ok({ checkedAt: at(0), rows, summary: healthSummary(rows, { policy: POLICY }) });
};
const setup = (r) => all(r, 'Box').find((n) => n.findAll((h) => h.type === 'Heading' && textOf(h) === 'Setup check').length > 0);
const setupRows = (r) =>
  setup(r)
    .findAll((n) => n.type === 'Lozenge')
    .map((l) => textOf(l));

describe('admin page: setup check', () => {
  test('the page loads when each state update renders on its own, as it does in Forge', async () => {
    // Forge's reconciler makes a legacy root (tag 0), like this test's renderer: an update made
    // after an await renders at once, before the next one. The page must survive every step.
    const reconciler = readFileSync(join(dirname(createRequire(import.meta.url).resolve('@forge/react')), 'reconciler.js'), 'utf8');
    assert.match(reconciler, /createContainer\(rootElement, 0, /);
    const { r } = await mountEntry(adminUrl, { getPolicy: ok(policyState()), healthCheck: health() });
    assert.ok(text(r).includes('Start from a preset'));
    assert.ok(text(r).includes('Save policy'));
  });

  test('it runs when the page opens, after the policy has loaded, and shows a row per check with its status in words', async () => {
    const { r, calls } = await mountEntry(adminUrl, { getPolicy: ok(policyState()), healthCheck: health() });
    assert.deepEqual(calls, [['getPolicy', undefined], ['healthCheck', undefined]]);
    const box = setup(r);
    assert.match(textOf(box), /Setup check Run setup check again All 8 checks passed\. Checked just now \(2026-12-10 12:00 UTC\)\./);
    // The exact time is in the text, not behind a hover. The one hover left is the full policy fingerprint.
    assert.deepEqual(box.findAll((n) => n.type === 'Tooltip').map((n) => n.props.content), ['ab'.repeat(32)]);
    assert.deepEqual(setupRows(r), ['OK', 'OK', 'OK', 'OK', 'OK', 'OK', 'OK', 'OK', 'Not checked']);
    assert.match(textOf(box), /Jira search OK Janus can search Jira issues\./);
    assert.match(textOf(box), /External MCP access Not checked Not checked: Janus cannot detect whether external MCP access is switched on for this site\. To check it by hand, follow "Enable the MCP tools for external clients" in the README\./);
    // It is the first section on the page: above the tabs.
    const page = text(r);
    assert.ok(page.indexOf('Setup check') < page.indexOf('Start from a preset'));
    assert.deepEqual(headings(r, 'h2').slice(0, 2), ['Setup check', 'Start from a preset']);
    // The icon beside each row is decoration: the lozenge carries the status.
    for (const icon of box.findAll((n) => n.type === 'Icon')) assert.equal(icon.props.label, '');
  });

  test('a failing and a warning row each show their fix; an ok row shows none', async () => {
    const reply = health({ runbooks: { ok: false, httpStatus: 401 }, incidents: { ok: true, notApplicable: true, typeNames: [] } });
    const { r } = await mountEntry(adminUrl, { getPolicy: ok(policyState()), healthCheck: reply });
    assert.deepEqual(setupRows(r), ['OK', 'Failed', 'Failed', 'Check', 'OK', 'OK', 'OK', 'OK', 'Not checked']);
    const body = textOf(setup(r));
    assert.match(body, /3 of 8 checks need attention\. A gate that uses a failed source is blocked\./);
    assert.match(body, /Confluence search Failed Janus could not search Confluence \(HTTP 401\)\. The runbook rule cannot be checked\. Install Janus on Confluence for this site, then run the setup check again\./);
    assert.match(body, /Incident issue type Check .* or turn off Check incidents\./);
    assert.match(body, /Jira search OK Janus can search Jira issues\. Confluence search/);
  });

  test('it sits with the blocked-policy notice: both are shown, the setup check first', async () => {
    const state = policyState({ invalid: ['freezeWindows'], blocking: ['freezeWindows'] });
    const reply = health({ policy: { ok: true, invalid: ['freezeWindows'], blocking: ['freezeWindows'], policyHash: 'ab'.repeat(32) } });
    const { r } = await mountEntry(adminUrl, { getPolicy: ok(state), healthCheck: reply });
    const page = text(r);
    const notice = all(r, 'SectionMessage').find((n) => n.props.title === 'A stored value is not valid, so gates are blocked');
    assert.ok(notice);
    assert.match(textOf(notice), /Every gate blocks until this is corrected: Change freeze windows\./);
    assert.match(textOf(setup(r)), /Stored policy Failed A stored value is not valid, so every gate is blocked: the change freezes\. Correct it on this page\. The notice under the setup check says how\./);
    assert.ok(page.indexOf('Setup check') < page.indexOf('A stored value is not valid, so gates are blocked'));
    assert.ok(page.indexOf('A stored value is not valid, so gates are blocked') < page.indexOf('Start from a preset'));
  });

  test('Run setup check again asks again and shows the new rows', async () => {
    const replies = { getPolicy: ok(policyState()), healthCheck: health({ jiraSearch: { ok: false, httpStatus: 503 } }) };
    const { r, calls } = await mountEntry(adminUrl, replies);
    assert.equal(setupRows(r)[0], 'Failed');
    replies.healthCheck = health();
    await click(button(r, 'Run setup check again')[0]);
    assert.deepEqual(calls.map(([name]) => name), ['getPolicy', 'healthCheck', 'healthCheck']);
    assert.equal(setupRows(r)[0], 'OK');
    assert.match(textOf(setup(r)), /All 8 checks passed\./);
  });

  test('a check that could not run says so and leaves no old rows on screen', async () => {
    const replies = { getPolicy: ok(policyState()), healthCheck: health() };
    const { r } = await mountEntry(adminUrl, replies);
    replies.healthCheck = { ok: false, code: 'ERROR', error: 'Janus could not complete the request. Try again.', invalid: [] };
    await click(button(r, 'Run setup check again')[0]);
    const box = setup(r);
    assert.equal(box.findAll((n) => n.type === 'SectionMessage')[0].props.title, 'Setup check could not run');
    assert.match(textOf(box), /Janus could not complete the request\. Try again\./);
    assert.deepEqual(setupRows(r), []);
    assert.doesNotMatch(textOf(box), /checks passed/);
    // The policy below is untouched.
    assert.ok(text(r).includes('Start from a preset'));
  });

  test('while it runs it says so, and claims nothing', async () => {
    let finish;
    const { r } = await mountEntry(adminUrl, { getPolicy: ok(policyState()), healthCheck: () => new Promise((resolve) => (finish = resolve)) });
    assert.match(textOf(setup(r)), /Running setup check Running setup check\./);
    assert.deepEqual(setupRows(r), []);
    await act(async () => finish(health()));
    assert.equal(setupRows(r).length, 9);
  });

  test('a status the page does not know is drawn as failed, never as OK', async () => {
    const reply = ok({ checkedAt: at(0), summary: { line: 'One row.' }, rows: [{ id: 'x', name: 'New check', status: 'great', detail: 'Something new.', fix: null }] });
    const { r } = await mountEntry(adminUrl, { getPolicy: ok(policyState()), healthCheck: reply });
    assert.deepEqual(setupRows(r), ['Failed']);
  });

  test('a check still in flight when the section leaves the page is dropped: nothing is set after it has gone', async () => {
    let finish;
    const errors = [];
    const original = console.error;
    console.error = (...args) => errors.push(args.join(' '));
    try {
      const { r } = await mountEntry(adminUrl, { getPolicy: ok(policyState()), healthCheck: () => new Promise((resolve) => (finish = resolve)) });
      assert.match(textOf(setup(r)), /Running setup check\./);
      await unmountAll();
      await act(async () => finish(health()));
      await settle();
      assert.deepEqual(errors, []);
    } finally {
      console.error = original;
    }
  });

  test('someone who is not a Jira admin sees neither the policy nor the setup check, and it is not run', async () => {
    const { r, calls } = await mountEntry(adminUrl, { getPolicy: { ok: false, code: 'FORBIDDEN', error: 'Only Jira administrators can view or change the Janus policy.', invalid: [] }, healthCheck: health() });
    assert.deepEqual(calls, [['getPolicy', undefined]]);
    assert.match(text(r), /Jira admins only/);
    assert.ok(!text(r).includes('Setup check'));
  });

  test('when the policy cannot be loaded, the setup check is still offered: it can say why', async () => {
    const { r, calls } = await mountEntry(adminUrl, { getPolicy: { ok: false, code: 'ERROR', error: 'Janus could not complete the request. Try again.', invalid: [] }, healthCheck: health({ storage: { ok: false, step: 'read' } }) });
    assert.deepEqual(calls.map(([name]) => name), ['getPolicy', 'healthCheck']);
    assert.match(text(r), /Policy not available/);
    assert.match(textOf(setup(r)), /App storage Failed Janus could not read its test record back\./);
  });
});

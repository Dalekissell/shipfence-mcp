// The release board: a Jira project page with one gate per unreleased version, worst first,
// and one for all open work in the project.
//
// It decides nothing. Rows come from the `listGates` resolver, which takes the project from
// the Forge context. Labels, ordering and counts come from policy/board.js and policy/panel.js.
// The verdict slab and the detail are the ones the issue panel uses (gate-detail.jsx).

import React, { useCallback, useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Badge,
  Button,
  DynamicTable,
  EmptyState,
  Heading,
  Icon,
  Inline,
  Link,
  LinkButton,
  LoadingButton,
  Lozenge,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
  SectionMessage,
  Stack,
  Text,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { ErrorSlab, GateDetail, SLAB, VERDICT_LOZENGE, VerdictSlab } from './gate-detail.jsx';
import { relativeTime, utcTime } from '../policy/panel.js';
import { boardOverrideNote, dueView, endedOverrides, noReceiptNote, rowName, rowView, sortRows, spotlight, spotlightTitle, summaryCounts, truncationNote } from '../policy/board.js';

const TICK_MS = 60 * 1000;
const ICON_COLOR = { blocked: 'color.icon.danger', warn: 'color.icon.warning', clear: 'color.icon.success', overridden: 'color.icon.discovery' };
const ERROR_TITLES = { VERSIONS_UNAVAILABLE: 'Versions could not be loaded', NO_PROJECT: 'ShipFence could not identify the project' };

const HEAD = {
  cells: [
    { key: 'release', content: 'Release' },
    { key: 'due', content: 'Due' },
    { key: 'verdict', content: 'Verdict' },
    { key: 'score', content: 'Score' },
    { key: 'reason', content: 'Main reason' },
    { key: 'failing', content: 'Failing' },
    { key: 'action', content: '' },
  ],
};

// The bridge rejects on network or platform errors; the board shows those as a failed load.
async function call(name, payload) {
  try {
    return await invoke(name, payload);
  } catch {
    return { ok: false, code: 'ERROR', error: 'ShipFence could not reach the app. Try again.' };
  }
}

const Subtle = ({ children }) => (
  <Text size="small" color="color.text.subtle">
    {children}
  </Text>
);

function Count({ word, appearance, n, isBold = true }) {
  return (
    <Inline space="space.075" alignBlock="center">
      <Lozenge appearance={appearance} isBold={isBold}>
        {word}
      </Lozenge>
      <Badge appearance="default">{n}</Badge>
    </Inline>
  );
}

// How many versions are in each state. The numbers count versions, not the project row.
function SummaryRow({ counts }) {
  return (
    <Inline space="space.200" shouldWrap>
      <Count word="Blocked" appearance={VERDICT_LOZENGE.blocked} n={counts.blocked} />
      <Count word="Warn" appearance={VERDICT_LOZENGE.warn} n={counts.warn} />
      <Count word="Clear" appearance={VERDICT_LOZENGE.clear} n={counts.clear} />
      {counts.overridden > 0 && <Count word="Overridden" appearance={VERDICT_LOZENGE.overridden} n={counts.overridden} />}
      {counts.unverified > 0 && <Count word="Could not verify" appearance={VERDICT_LOZENGE.blocked} n={counts.unverified} isBold={false} />}
    </Inline>
  );
}

function NextRelease({ row, projectKey, now, onOpen }) {
  return (
    <Stack space="space.100">
      <Heading size="small" as="h2">
        {spotlightTitle(row, projectKey)}
      </Heading>
      {/* A row with no answer is drawn as blocked, never as a pass. */}
      {row.gate ? <VerdictSlab gate={row.gate} now={now} headingLevel="h3" /> : <ErrorSlab error={row.error} headingLevel="h3" />}
      <Inline alignInline="end">
        <Button onClick={() => onOpen(row.key)}>View checks</Button>
      </Inline>
    </Stack>
  );
}

function DueCell({ row }) {
  const due = dueView(row);
  if (due.kind === 'overdue') {
    return (
      <Inline space="space.075" alignBlock="center" shouldWrap>
        <Lozenge appearance="removed">Overdue</Lozenge>
        <Subtle>{due.text}</Subtle>
      </Inline>
    );
  }
  return due.kind === 'date' ? <Text>{due.text}</Text> : <Subtle>{due.text}</Subtle>;
}

function VerdictCell({ view }) {
  return (
    <Inline space="space.050" alignBlock="center">
      {/* The lozenge says the status in words, so the icon is decoration only. */}
      <Icon glyph={view.unverified ? 'question-circle' : SLAB[view.view.key].glyph} label="" color={ICON_COLOR[view.view.key]} />
      {view.unverified && !view.failed ? (
        <Lozenge appearance={VERDICT_LOZENGE.blocked}>Could not verify</Lozenge>
      ) : (
        <Lozenge appearance={VERDICT_LOZENGE[view.view.key]} isBold>
          {view.view.lozenge}
        </Lozenge>
      )}
    </Inline>
  );
}

function tableRow(row, { projectKey, now, highlighted, onOpen }) {
  const view = rowView(row, now);
  const name = rowName(row, projectKey);
  return {
    key: row.key,
    isHighlighted: highlighted,
    cells: [
      {
        key: 'release',
        content: row.url ? (
          <Link href={row.url} openNewTab>
            {name}
          </Link>
        ) : (
          <Text weight="medium">{name}</Text>
        ),
      },
      { key: 'due', content: <DueCell row={row} /> },
      { key: 'verdict', content: <VerdictCell view={view} /> },
      { key: 'score', content: view.score === null ? <Subtle>No score</Subtle> : <Text weight="semibold">{view.score}</Text> },
      { key: 'reason', content: <Text maxLines={2}>{view.reason}</Text> },
      { key: 'failing', content: view.failing === null ? <Subtle>Not known</Subtle> : <Badge appearance={view.failing > 0 ? 'removed' : 'default'}>{view.failing}</Badge> },
      {
        key: 'action',
        content: (
          <Button spacing="compact" onClick={() => onOpen(row.key)}>
            View checks
          </Button>
        ),
      },
    ],
  };
}

// The detail is the issue panel's own body, read-only: no re-run, no history, no override.
// A recorded row shows its receipt in the foot, as the panel does. The dialog's title is its
// first heading, so the verdict is the second level and the rule cards the third.
function DetailModal({ row, projectKey, onClose }) {
  const name = rowName(row, projectKey);
  return (
    <Modal onClose={onClose} width="large">
      <ModalHeader>
        <ModalTitle>{row.kind === 'version' ? `${name}: release gate` : `${name}: gate`}</ModalTitle>
      </ModalHeader>
      <ModalBody>
        <GateDetail gate={row.gate} error={row.gate ? null : row.error} headingLevel="h2" overrideNote={boardOverrideNote(row.gate)} receiptNote={noReceiptNote(row.gate)} />
      </ModalBody>
      <ModalFooter>
        <Button appearance="subtle" onClick={onClose}>
          Close
        </Button>
        {row.url && (
          <LinkButton href={row.url} target="_blank">
            Open version in Jira
          </LinkButton>
        )}
      </ModalFooter>
    </Modal>
  );
}

function Board({ board, now, onOpen }) {
  const { projectKey, versions } = board;
  const next = spotlight(board.rows);
  const rows = sortRows(board.rows, now);
  const truncated = truncationNote(versions);
  return (
    <Stack space="space.300">
      {versions.shown === 0 ? (
        <EmptyState
          header="No unreleased versions"
          headingLevel={2}
          description="ShipFence checks each unreleased version in this project. Create a version in Releases, then come back here. Or open any issue and use the ShipFence release gate panel."
          primaryAction={board.releasesUrl ? <LinkButton href={board.releasesUrl}>Open Releases</LinkButton> : undefined}
        />
      ) : (
        <SummaryRow counts={summaryCounts(board.rows, now)} />
      )}
      {next && <NextRelease row={next} projectKey={projectKey} now={now} onOpen={onOpen} />}
      {/* Under the summary and the next release, so the page still opens on the state of the project. */}
      {truncated && (
        <SectionMessage appearance="information" title="Not every version is shown">
          <Text>{truncated}</Text>
        </SectionMessage>
      )}
      <DynamicTable
        caption="Unreleased versions, worst verdict first, then all open work in the project"
        head={HEAD}
        rows={rows.map((row) => tableRow(row, { projectKey, now, highlighted: Boolean(next) && row.key === next.key, onOpen }))}
        rowsPerPage={20}
      />
      <Stack space="space.050">
        <Subtle>
          Fixed rules, no AI in the verdict. Results are from {relativeTime(board.checkedAt, now)} ({utcTime(board.checkedAt)}).
        </Subtle>
        <Subtle>Rows show issue keys only. Overrides are recorded on an issue, in its ShipFence panel.</Subtle>
      </Stack>
    </Stack>
  );
}

function App() {
  const [board, setBoard] = useState(null);
  const [failure, setFailure] = useState(null);
  const [loading, setLoading] = useState(true);
  const [openKey, setOpenKey] = useState(null);
  const [now, setNow] = useState(() => Date.now());

  // The payload is empty: the app takes the project from the page it is on.
  const load = useCallback(async () => {
    setLoading(true);
    const res = await call('listGates');
    setLoading(false);
    setNow(Date.now());
    if (res.ok) {
      setFailure(null);
      setBoard(res.data);
    } else {
      // No answer is not a pass: the last verdicts are not left on screen as if they were current.
      setBoard(null);
      setOpenKey(null);
      setFailure({ error: res.error, code: res.code });
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // Display only: once a minute "Results are from" is worded again. A tick re-runs nothing.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);

  // When an override's time runs out with the board open, the row it covered is no longer
  // covered, and the slab, the lozenge and the counts would go on saying it is. The board is
  // read again, once for each override that ends, and the engine decides what the row says
  // next. This is the only read the clock ever starts.
  const reloadedFor = useRef('');
  const ended = board ? endedOverrides(board.rows, now).join(' ') : '';
  useEffect(() => {
    if (ended === '' || reloadedFor.current === ended) return;
    reloadedFor.current = ended;
    load();
  }, [ended, load]);

  const forbidden = failure !== null && failure.code === 'FORBIDDEN';
  const openRow = board && openKey ? board.rows.find((row) => row.key === openKey) || null : null;

  return (
    <Stack space="space.300">
      <Stack space="space.100">
        <Inline spread="space-between" alignBlock="center" shouldWrap space="space.100">
          <Heading size="large" as="h1">
            Release gates
          </Heading>
          {board && (
            <LoadingButton onClick={load} isLoading={loading}>
              Re-run all gates
            </LoadingButton>
          )}
        </Inline>
        <Text color="color.text.subtle">Every unreleased version in this project, checked against the ShipFence policy.</Text>
      </Stack>

      {forbidden && (
        <SectionMessage appearance="warning" title="You cannot see release gates here">
          <Text>{failure.error}</Text>
        </SectionMessage>
      )}
      {failure && !forbidden && (
        <Stack space="space.150">
          <SectionMessage appearance="error" title={ERROR_TITLES[failure.code] || 'Release gates could not be loaded'}>
            <Text>{failure.error}</Text>
            <Text>No release is shown as passing while the gates cannot be read.</Text>
          </SectionMessage>
          <Inline>
            <LoadingButton appearance="primary" onClick={load} isLoading={loading}>
              Try again
            </LoadingButton>
          </Inline>
        </Stack>
      )}
      {!board && !failure && (
        <Stack space="space.150">
          <Subtle>Checking every unreleased version. This can take a few seconds.</Subtle>
          <DynamicTable caption="Unreleased versions" head={HEAD} rows={[]} isLoading />
        </Stack>
      )}
      {board && <Board board={board} now={now} onOpen={setOpenKey} />}
      <ModalTransition>{openRow && <DetailModal row={openRow} projectKey={board.projectKey} onClose={() => setOpenKey(null)} />}</ModalTransition>
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

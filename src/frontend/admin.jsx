import React, { useEffect, useRef, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  DatePicker,
  DynamicTable,
  EmptyState,
  ErrorMessage,
  Heading,
  HelperMessage,
  Icon,
  Inline,
  Label,
  LoadingButton,
  Lozenge,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
  RadioGroup,
  SectionMessage,
  Spinner,
  Stack,
  Tab,
  TabList,
  TabPanel,
  Tabs,
  Text,
  Textfield,
  TimePicker,
  Toggle,
  Tooltip,
  User,
  xcss,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { LIMITS } from '../policy/defaults.js';
import { parsePolicyForm } from '../policy/admin.js';
import { applyPreset, detectPreset } from '../policy/presets.js';
import { shortHash } from '../policy/panel.js';

const wholeNumber = (min, max) => `Enter a whole number from ${min} to ${max}.`;
const NAME_LIST = 'Enter one or more names, separated by commas.';

// Field order is the order on the page. Help text says what a looser value means.
const SECTIONS = [
  {
    title: 'Blockers',
    fields: [
      { key: 'maxOpenBlockers', type: 'number', label: 'Open blockers allowed', help: '0 blocks on any open blocker.', error: wholeNumber(0, LIMITS.maxOpenBlockers) },
      { key: 'blockerPriorities', type: 'list', label: 'Blocker priorities', help: 'Comma-separated priority names.', error: NAME_LIST },
      { key: 'blockerLabels', type: 'list', label: 'Blocker labels', help: 'Comma-separated labels.', error: NAME_LIST },
    ],
  },
  {
    title: 'Incidents',
    fields: [
      { key: 'checkIncidents', type: 'toggle', label: 'Check incidents', help: 'Off: the incident rule is skipped. Use this on a site with no incident issue type.' },
      { key: 'blockOnActiveP1', type: 'toggle', label: 'Block on an active P1 incident' },
      { key: 'warnOnActiveP2', type: 'toggle', label: 'Warn on an active P2 incident' },
      { key: 'incidentIssueTypes', type: 'list', label: 'Incident issue types', help: 'Comma-separated issue type names.', error: NAME_LIST },
      {
        key: 'incidentProjectKeys',
        type: 'list',
        label: 'Incident projects',
        help: 'Comma-separated project keys. Empty searches all projects.',
        error: 'Enter project keys such as OPS, separated by commas, or leave this empty.',
      },
    ],
  },
  {
    title: 'Runbook',
    fields: [
      { key: 'requireRollbackRunbook', type: 'toggle', label: 'Require a rollback runbook' },
      { key: 'maxStaleDocDays', type: 'number', label: 'Runbook is stale after (days)', error: wholeNumber(1, LIMITS.maxStaleDocDays) },
    ],
  },
  {
    title: 'Release scope',
    fields: [
      {
        key: 'maxUnfinishedIssues',
        type: 'number',
        label: 'Unfinished issues allowed in a release',
        help: "Empty: not checked. Counts open issues that carry the release's fix version, not counting the gated issue itself. Applies only when the gate has a release.",
        error: `Leave this empty, or enter a whole number from 0 to ${LIMITS.maxUnfinishedIssues}.`,
      },
    ],
  },
  {
    title: 'Overrides and failures',
    fields: [
      { key: 'allowOverrides', type: 'toggle', label: 'Allow audited overrides' },
      { key: 'allowMcpOverrides', type: 'toggle', label: 'Allow overrides through MCP', help: 'Off: overrides only from the Jira issue panel.' },
      { key: 'maxOverrideHours', type: 'number', label: 'Longest override (hours)', error: wholeNumber(1, LIMITS.maxOverrideHours) },
      { key: 'failClosed', type: 'toggle', label: 'Block when a source cannot be read', help: 'Off: an unreadable source only warns.' },
    ],
  },
];

const FIELD_LABELS = { freezeWindows: 'Change freeze windows' };
for (const section of SECTIONS) for (const field of section.fields) FIELD_LABELS[field.key] = field.label;
const labelOf = (key) => FIELD_LABELS[key] || key;

const PRESET_OPTIONS = [
  {
    value: 'strict',
    label: 'Strict. For regulated or high-traffic services. No open blockers, runbook updated within 14 days, overrides up to 24 hours, panel only.',
  },
  { value: 'standard', label: 'Standard. The defaults. No open blockers, runbook within 30 days, overrides up to 72 hours.' },
  { value: 'relaxed', label: 'Relaxed. For internal tools. One open blocker warns instead of blocking, runbook optional, runbook within 90 days.' },
  { value: 'custom', label: 'Custom. Shown when the fields do not match a preset.', isDisabled: true },
].map((option) => ({ ...option, name: 'sf-preset' }));
const PRESET_TITLES = { strict: 'Strict', standard: 'Standard', relaxed: 'Relaxed' };

const card = xcss({
  padding: 'space.200',
  borderColor: 'color.border',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderRadius: 'border.radius',
});

// Freeze windows stay a list of objects; every other value becomes what its field edits.
const toForm = (policy) => {
  const form = {};
  for (const [key, value] of Object.entries(policy)) {
    if (key === 'freezeWindows') form[key] = value;
    else if (Array.isArray(value)) form[key] = value.join(', ');
    else if (typeof value === 'number') form[key] = String(value);
    else form[key] = value === null ? '' : value;
  }
  return form;
};

const show = (v) => {
  if (v === null || v === undefined) return '(not set)';
  if (typeof v === 'boolean') return v ? 'On' : 'Off';
  return Array.isArray(v) ? (v.length ? v.join(', ') : '(none)') : String(v);
};

// Every time on this page is UTC and says so. Nothing is converted to the viewer's zone.
const utc = (iso) => (typeof iso === 'string' && iso.length >= 16 ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : String(iso));

const ago = (iso) => {
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} h ago` : `${Math.floor(hours / 24)} d ago`;
};

async function call(name, payload) {
  try {
    return await invoke(name, payload);
  } catch {
    return { ok: false, error: 'ShipFence could not reach the app. Try again.', invalid: [] };
  }
}

// ---------------------------------------------------------------------------
// Setup check
// ---------------------------------------------------------------------------
// The rows arrive worded from the app (policy/health.js). This only draws them.
const HEALTH_LOOK = {
  ok: { glyph: 'check-circle', color: 'color.icon.success', lozenge: 'success', word: 'OK' },
  warn: { glyph: 'warning', color: 'color.icon.warning', lozenge: 'moved', word: 'Check' },
  fail: { glyph: 'cross-circle', color: 'color.icon.danger', lozenge: 'removed', word: 'Failed' },
  info: { glyph: 'info', color: 'color.icon.subtle', lozenge: 'default', word: 'Not checked' },
};

function SetupRow({ row }) {
  // A status this page does not know is drawn as failed, never as OK.
  const look = HEALTH_LOOK[row.status] || HEALTH_LOOK.fail;
  const detail = (
    <Text size="small" color="color.text.subtle">
      {row.detail}
    </Text>
  );
  return (
    <Inline space="space.100" alignBlock="start">
      {/* The lozenge says the status in words, so the icon is decoration only. */}
      <Icon glyph={look.glyph} label="" color={look.color} />
      <Stack space="space.025" grow="fill">
        <Inline spread="space-between" alignBlock="center" shouldWrap space="space.100">
          <Text weight="semibold">{row.name}</Text>
          <Lozenge appearance={look.lozenge}>{look.word}</Lozenge>
        </Inline>
        {row.value ? <Tooltip content={row.value}>{detail}</Tooltip> : detail}
        {row.fix && <Text size="small">{row.fix}</Text>}
      </Stack>
    </Inline>
  );
}

// Runs when the page opens and when asked. It shows whether the app can read what a gate
// needs, so a "Could not verify" on a gate can be traced to its cause here.
function SetupCheck() {
  const [check, setCheck] = useState(null);
  const [error, setError] = useState(null);
  const [checking, setChecking] = useState(true);

  // False once this section has left the page. An answer that arrives after that is dropped.
  const onPage = useRef(true);

  const run = async () => {
    setChecking(true);
    const res = await call('healthCheck');
    if (!onPage.current) return;
    setChecking(false);
    if (res.ok) {
      setError(null);
      setCheck(res.data);
    } else {
      // A check that did not run leaves no old rows on screen as if they were current.
      setCheck(null);
      setError(res.error);
    }
  };

  useEffect(() => {
    onPage.current = true;
    run();
    return () => {
      onPage.current = false;
    };
  }, []);

  return (
    <Box xcss={card}>
      <Stack space="space.150">
        <Inline spread="space-between" alignBlock="center" shouldWrap space="space.100">
          <Heading size="small" as="h2">
            Setup check
          </Heading>
          <LoadingButton onClick={run} isLoading={checking}>
            Run setup check again
          </LoadingButton>
        </Inline>
        {!check && !error && (
          <Inline space="space.100" alignBlock="center">
            <Spinner size="small" label="Running setup check" />
            <Text color="color.text.subtle">Running setup check.</Text>
          </Inline>
        )}
        {error && (
          <SectionMessage appearance="error" title="Setup check could not run">
            <Text>{error}</Text>
          </SectionMessage>
        )}
        {check && (
          <>
            <Text color="color.text.subtle">
              {check.summary.line} Checked {ago(check.checkedAt)} ({utc(check.checkedAt)}).
            </Text>
            <Stack space="space.100">
              {check.rows.map((row) => (
                <SetupRow key={row.id} row={row} />
              ))}
            </Stack>
          </>
        )}
      </Stack>
    </Box>
  );
}

function Field({ field, value, invalid, storedInvalid, onChange }) {
  const id = `sf-${field.key}`;
  if (field.type === 'toggle') {
    return (
      <Stack space="space.0">
        <Inline space="space.100" alignBlock="center">
          <Toggle id={id} isChecked={value === true} onChange={(e) => onChange(field.key, e.target.checked)} />
          <Label labelFor={id}>{field.label}</Label>
        </Inline>
        {field.help && <HelperMessage>{field.help}</HelperMessage>}
      </Stack>
    );
  }
  const isNumber = field.type === 'number';
  return (
    <Stack space="space.050">
      <Label labelFor={id}>{field.label}</Label>
      <Textfield
        id={id}
        type={isNumber ? 'number' : 'text'}
        width={isNumber ? 'small' : 'xlarge'}
        value={value ?? ''}
        isInvalid={invalid || storedInvalid}
        onChange={(e) => onChange(field.key, e.target.value)}
      />
      {invalid && <ErrorMessage>{field.error}</ErrorMessage>}
      {storedInvalid && (
        <ErrorMessage>
          The stored value for this setting was not valid, so every gate is blocked. Save policy replaces it with what this field
          shows, and the change is recorded.
        </ErrorMessage>
      )}
      {field.help && <HelperMessage>{field.help}</HelperMessage>}
    </Stack>
  );
}

function Confirm({ title, body, action, busy, error, onConfirm, onClose }) {
  return (
    <Modal onClose={onClose} width="small">
      <ModalHeader>
        <ModalTitle>{title}</ModalTitle>
      </ModalHeader>
      <ModalBody>
        <Stack space="space.100">
          <Text>{body}</Text>
          {error && (
            <SectionMessage appearance="error">
              <Text>{error}</Text>
            </SectionMessage>
          )}
        </Stack>
      </ModalBody>
      <ModalFooter>
        <Button appearance="subtle" onClick={onClose}>
          Cancel
        </Button>
        <LoadingButton appearance="danger" onClick={onConfirm} isLoading={busy}>
          {action}
        </LoadingButton>
      </ModalFooter>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Change freezes
// ---------------------------------------------------------------------------
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const WINDOW_NAME = new RegExp(`^[A-Za-z0-9][A-Za-z0-9 ._-]{0,${LIMITS.freezeNameLength - 1}}$`);
const DAY_MS = 24 * 60 * 60 * 1000;

const blankWindow = () => ({ id: null, name: '', fromDay: '', fromTime: '00:00', toDay: '', toTime: '00:00' });
const editWindow = (w) => ({ id: w.id, name: w.name, fromDay: w.from.slice(0, 10), fromTime: w.from.slice(11, 16), toDay: w.to.slice(0, 10), toTime: w.to.slice(11, 16) });

/**
 * Check the modal's values and build the window. This is for a clear message next to the
 * field; the resolver validates again, strictly, before anything is saved.
 */
function readWindow(draft) {
  const errors = {};
  const name = draft.name.trim();
  if (name === '') {
    errors.name = 'Enter a name.';
  } else if (!WINDOW_NAME.test(name)) {
    errors.name = `Use letters, numbers, spaces, dots, dashes and underscores, up to ${LIMITS.freezeNameLength} characters, starting with a letter or number.`;
  }
  const instant = (day, time) => (DAY.test(day) && TIME.test(time) ? `${day}T${time}:00.000Z` : null);
  const from = instant(draft.fromDay, draft.fromTime);
  const to = instant(draft.toDay, draft.toTime);
  if (!from) errors.from = 'Choose a start date and a time as HH:MM, in UTC.';
  if (!to) errors.to = 'Choose an end date and a time as HH:MM, in UTC.';
  if (from && to) {
    const span = Date.parse(to) - Date.parse(from);
    if (!(span > 0)) errors.to = 'Ends must be after Starts.';
    else if (span > LIMITS.freezeSpanDays * DAY_MS) errors.to = `A window can last up to ${LIMITS.freezeSpanDays} days.`;
  }
  return Object.keys(errors).length ? { errors } : { errors, window: { name, from, to } };
}

function statusOf(w, now) {
  if (Date.parse(w.to) <= now) return { text: 'Ended', appearance: 'default' };
  if (Date.parse(w.from) <= now) return { text: 'Active now', appearance: 'inprogress' };
  return { text: 'Upcoming', appearance: 'default' };
}

function WindowModal({ draft, errors, error, busy, onChange, onSave, onClose }) {
  const set = (key) => (value) => onChange({ ...draft, [key]: value });
  return (
    <Modal onClose={onClose} width="medium">
      <ModalHeader>
        <ModalTitle>{draft.id ? 'Edit freeze window' : 'Add freeze window'}</ModalTitle>
      </ModalHeader>
      <ModalBody>
        <Stack space="space.150">
          <Text>
            All times are UTC. A window blocks from its start up to, but not including, its end. Editing the name or the times
            makes it a new window: an override recorded for the old one no longer covers it.
          </Text>
          {error && (
            <SectionMessage appearance="error">
              <Text>{error}</Text>
            </SectionMessage>
          )}
          <Stack space="space.050">
            <Label labelFor="sf-fw-name">Name</Label>
            <Textfield id="sf-fw-name" value={draft.name} isInvalid={Boolean(errors.name)} maxLength={LIMITS.freezeNameLength} onChange={(e) => set('name')(e.target.value)} />
            {errors.name && <ErrorMessage>{errors.name}</ErrorMessage>}
            <HelperMessage>Shown on the gate, for example Holiday freeze.</HelperMessage>
          </Stack>
          <Stack space="space.050">
            <Label labelFor="sf-fw-from-day">Starts (UTC)</Label>
            <Inline space="space.100" shouldWrap>
              <DatePicker id="sf-fw-from-day" value={draft.fromDay} isInvalid={Boolean(errors.from)} dateFormat="YYYY-MM-DD" placeholder="YYYY-MM-DD" onChange={set('fromDay')} />
              <TimePicker id="sf-fw-from-time" label="Start time, UTC" value={draft.fromTime} isInvalid={Boolean(errors.from)} timeFormat="HH:mm" placeholder="HH:MM" timeIsEditable onChange={set('fromTime')} />
            </Inline>
            {errors.from && <ErrorMessage>{errors.from}</ErrorMessage>}
          </Stack>
          <Stack space="space.050">
            <Label labelFor="sf-fw-to-day">Ends (UTC)</Label>
            <Inline space="space.100" shouldWrap>
              <DatePicker id="sf-fw-to-day" value={draft.toDay} isInvalid={Boolean(errors.to)} dateFormat="YYYY-MM-DD" placeholder="YYYY-MM-DD" onChange={set('toDay')} />
              <TimePicker id="sf-fw-to-time" label="End time, UTC" value={draft.toTime} isInvalid={Boolean(errors.to)} timeFormat="HH:mm" placeholder="HH:MM" timeIsEditable onChange={set('toTime')} />
            </Inline>
            {errors.to && <ErrorMessage>{errors.to}</ErrorMessage>}
          </Stack>
        </Stack>
      </ModalBody>
      <ModalFooter>
        <Button appearance="subtle" onClick={onClose}>
          Cancel
        </Button>
        <LoadingButton appearance="primary" onClick={onSave} isLoading={busy}>
          Save freeze window
        </LoadingButton>
      </ModalFooter>
    </Modal>
  );
}

function FreezeTab({ windows, unreadable, onSaved }) {
  const [draft, setDraft] = useState(null);
  const [errors, setErrors] = useState({});
  const [deleting, setDeleting] = useState(null);
  const [clearing, setClearing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const close = () => {
    setDraft(null);
    setDeleting(null);
    setClearing(false);
    setErrors({});
    setError(null);
  };
  const openAdd = () => {
    close();
    setDraft(blankWindow());
  };
  const openEdit = (w) => {
    close();
    setDraft(editWindow(w));
  };

  // One change is sent, never the list: the app applies it to the windows as stored now, so
  // a page loaded earlier cannot undo another admin's change. The app makes every id; the id
  // sent here only says which stored window to edit or delete.
  const send = async (operation, okText) => {
    setBusy(true);
    setError(null);
    const res = await call('saveFreezeWindows', { operation });
    setBusy(false);
    if (!res.ok) return setError(res.error);
    close();
    return onSaved(res.data, okText);
  };
  const save = () => {
    const read = readWindow(draft);
    setErrors(read.errors);
    if (!read.window) return null;
    const operation = draft.id ? { op: 'edit', id: draft.id, window: read.window } : { op: 'add', window: read.window };
    return send(operation, `Freeze window ${read.window.name} saved. It applies to the next gate run.`);
  };
  const remove = () => send({ op: 'delete', id: deleting.id }, `Freeze window ${deleting.name} deleted.`);
  const clear = () => send({ op: 'clear-invalid' }, 'Change freezes cleared. Gates no longer block for this reason. Add the windows you need again.');

  // The stored value is not a list of windows the app can read. There is nothing to list or
  // edit, and saving the Policy tab does not change it. Clearing is the one thing offered.
  if (unreadable) {
    return (
      <Stack space="space.200">
        <SectionMessage appearance="error" title="The stored change freezes cannot be read">
          <Stack space="space.100">
            <Text>
              Every gate on this site is blocked until this is fixed. An override cannot cover it. Save policy does not change
              the stored change freezes.
            </Text>
            <Text>
              Clear them to stop the block, then add the windows you need again. Clearing is recorded in the change history.
              If the value comes from the SHIPFENCE_POLICY variable, correct the variable instead.
            </Text>
          </Stack>
        </SectionMessage>
        <Inline>
          <Button appearance="danger" onClick={() => setClearing(true)}>
            Clear change freezes
          </Button>
        </Inline>
        <ModalTransition>
          {clearing && (
            <Confirm
              title="Clear all change freezes?"
              body="All change freezes will be removed. The stored value cannot be read, so no window in it can be kept. Gates stop blocking for this reason. The change is recorded."
              action="Clear change freezes"
              busy={busy}
              error={error}
              onConfirm={clear}
              onClose={close}
            />
          )}
        </ModalTransition>
      </Stack>
    );
  }

  const now = Date.now();
  const full = windows.length >= LIMITS.freezeWindows;
  const rows = [...windows]
    .sort((a, b) => a.from.localeCompare(b.from) || a.id.localeCompare(b.id))
    .map((w) => {
      const status = statusOf(w, now);
      return {
        key: w.id,
        cells: [
          { key: 'name', content: <Text>{w.name}</Text> },
          { key: 'from', content: <Text>{utc(w.from)}</Text> },
          { key: 'to', content: <Text>{utc(w.to)}</Text> },
          { key: 'status', content: <Lozenge appearance={status.appearance}>{status.text}</Lozenge> },
          {
            key: 'actions',
            content: (
              <Inline space="space.050">
                <Button spacing="compact" onClick={() => openEdit(w)}>
                  Edit
                </Button>
                <Button spacing="compact" appearance="subtle" onClick={() => setDeleting(w)}>
                  Delete
                </Button>
              </Inline>
            ),
          },
        ],
      };
    });

  const addButton = (
    <Button appearance="primary" onClick={openAdd} isDisabled={full}>
      Add freeze window
    </Button>
  );

  return (
    <Stack space="space.200">
      <Text>
        During a change freeze, every gate on this site blocks, whatever else passes. An audited override can cover an active
        freeze; a different freeze blocks again. All times are UTC. They are stored as UTC instants ending in Z; a time with an
        offset, +00:00 included, is not accepted.
      </Text>
      {windows.length > 0 && (
        <Inline space="space.100" alignBlock="center">
          {addButton}
          {full && <Text size="small">Up to {LIMITS.freezeWindows} windows. Delete one to add another.</Text>}
        </Inline>
      )}
      <DynamicTable
        caption="Change freeze windows (times in UTC)"
        head={{
          cells: [
            { key: 'name', content: 'Name' },
            { key: 'from', content: 'Starts (UTC)' },
            { key: 'to', content: 'Ends (UTC)' },
            { key: 'status', content: 'Status' },
            { key: 'actions', content: 'Actions' },
          ],
        }}
        rows={rows}
        emptyView={
          <EmptyState
            header="No change freezes"
            description="Add a window to block releases over a holiday, an audit or a launch."
            primaryAction={addButton}
          />
        }
      />
      <ModalTransition>
        {draft && <WindowModal draft={draft} errors={errors} error={error} busy={busy} onChange={setDraft} onSave={save} onClose={close} />}
        {deleting && (
          <Confirm
            title={`Delete ${deleting.name}?`}
            body="Gates stop checking this window. The change is recorded."
            action="Delete"
            busy={busy}
            error={error}
            onConfirm={remove}
            onClose={close}
          />
        )}
      </ModalTransition>
    </Stack>
  );
}

// ---------------------------------------------------------------------------
// Change history
// ---------------------------------------------------------------------------
const windowSpan = (w) => `${utc(w?.from)} to ${utc(w?.to)}`;

const windowList = (list) => {
  if (!Array.isArray(list) || list.length === 0) return 'no freeze windows';
  return list.map((w) => `${w?.name} (${windowSpan(w)})`).join('; ');
};

function changeText(c) {
  // The old value is described, never shown: it was not valid, and it is not kept.
  if (c.change === 'invalid-replaced') {
    const now = c.key === 'freezeWindows' ? windowList(c.to) : show(c.to);
    return `${labelOf(c.key)}: an invalid stored value (${c.was}) was replaced with ${now}`;
  }
  if (c.key === 'freezeWindows' && c.change === 'added') return `Added freeze window ${c.window?.name} (${windowSpan(c.window)})`;
  if (c.key === 'freezeWindows' && c.change === 'removed') return `Deleted freeze window ${c.window?.name} (${windowSpan(c.window)})`;
  if (c.key === 'freezeWindows' && c.change === 'changed') {
    return `Changed freeze window ${c.from?.name} (${windowSpan(c.from)}) to ${c.to?.name} (${windowSpan(c.to)})`;
  }
  return `${labelOf(c.key)}: ${show(c.from)} to ${show(c.to)}`;
}

function History({ history }) {
  if (!history.length) return <Text>No policy changes recorded yet.</Text>;
  const rows = history.map((h, i) => ({
    key: `${h.at}-${i}`,
    cells: [
      {
        key: 'at',
        content: (
          <Stack space="space.0">
            <Text>{utc(h.at)}</Text>
            <Text size="small" color="color.text.subtle">
              {ago(h.at)}
            </Text>
          </Stack>
        ),
      },
      { key: 'by', content: h.by ? <User accountId={h.by} /> : <Text>unknown</Text> },
      {
        key: 'changes',
        content: (
          <Stack space="space.050">
            {h.changes.map((c, n) => (
              <Text key={`${c.key}-${n}`}>{changeText(c)}</Text>
            ))}
          </Stack>
        ),
      },
    ],
  }));
  return (
    <DynamicTable
      caption="Policy changes, newest first"
      head={{ cells: [{ key: 'at', content: 'When (UTC)' }, { key: 'by', content: 'Changed by' }, { key: 'changes', content: 'Change' }] }}
      rows={rows}
    />
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------
function App() {
  const [state, setState] = useState(null);
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(null);
  const [message, setMessage] = useState(null);
  const [invalid, setInvalid] = useState([]);
  const [confirmReset, setConfirmReset] = useState(false);

  const apply = (res, okText) => {
    setBusy(null);
    if (res.ok) {
      // The form is set before the state. Forge renders after each of these on its own, and
      // the page reads the form as soon as there is a state.
      setForm(toForm(res.data.policy));
      setState(res.data);
      setInvalid([]);
      setMessage(okText ? { appearance: 'success', text: okText } : null);
    } else {
      setInvalid(res.invalid || []);
      setMessage({ appearance: 'error', text: res.error, code: res.code });
    }
  };

  useEffect(() => {
    call('getPolicy').then((res) => apply(res, null));
  }, []);

  if (!state && !message) return <Spinner label="Loading policy" />;
  if (!state && message.code === 'FORBIDDEN') {
    return (
      <SectionMessage appearance="warning" title="Jira admins only">
        <Text>You need the Administer Jira permission to change the ShipFence policy.</Text>
      </SectionMessage>
    );
  }
  if (!state) {
    // The setup check is still offered: it can say why the policy did not load.
    return (
      <Stack space="space.300">
        <SetupCheck />
        <SectionMessage appearance="error" title="Policy not available">
          <Text>{message.text}</Text>
        </SectionMessage>
      </Stack>
    );
  }
  // The page below reads the form. Never draw it without one.
  if (!form) return <Spinner label="Loading policy" />;

  const candidate = parsePolicyForm(form);
  const preset = detectPreset(candidate);
  const unsaved = JSON.stringify(candidate) !== JSON.stringify(state.policy);
  const blocking = state.blocking || [];
  const windowsUnreadable = blocking.includes('freezeWindows');
  const defaulted = state.invalid.filter((key) => !blocking.includes(key));

  const onChange = (key, value) => setForm((f) => ({ ...f, [key]: value }));
  const onPreset = (name) => {
    if (!PRESET_TITLES[name]) return;
    // A preset fills its own settings only; site names, freeze windows and the release limit stay.
    setForm((f) => ({ ...f, ...toForm(applyPreset(name)) }));
    setMessage({ appearance: 'information', text: `${PRESET_TITLES[name]} preset applied to the form. Review the fields, then save.` });
  };
  const save = async () => {
    setBusy('save');
    // Change freeze windows are not part of this save. The app keeps the ones it has stored.
    const settings = Object.fromEntries(Object.entries(form).filter(([key]) => key !== 'freezeWindows'));
    apply(await call('savePolicy', { policy: settings }), 'Policy saved. It applies to the next gate run.');
  };
  const reset = async () => {
    setBusy('reset');
    const res = await call('resetPolicy');
    setConfirmReset(false);
    apply(res, 'Stored policy removed. Defaults and the SHIPFENCE_POLICY variable apply.');
  };
  // A freeze window save changes that one setting. Unsaved edits on the Policy tab are kept.
  const onWindowsSaved = (data, okText) => {
    setState(data);
    setForm((f) => ({ ...f, freezeWindows: data.policy.freezeWindows }));
    setMessage({ appearance: 'success', text: okText });
  };

  return (
    <Stack space="space.300">
      <Stack space="space.050">
        <Text>
          These thresholds decide every ShipFence verdict on this site. The gate is deterministic: the same Jira and Confluence
          data with the same policy always gives the same verdict. Every change is recorded in the change history.
        </Text>
        {state.policyHash && (
          <Tooltip content={`Full policy fingerprint: ${state.policyHash}`}>
            <Text size="small" color="color.text.subtle">
              Fingerprint of the policy in effect: {shortHash(state.policyHash)}. A verdict made with this policy shows the same
              value next to its receipt.{blocking.length > 0 ? ' A stored value is not valid. The fingerprint is of the policy with the default in its place.' : ''}
            </Text>
          </Tooltip>
        )}
      </Stack>
      <SetupCheck />
      {blocking.length > 0 && (
        <SectionMessage appearance="error" title="A stored value is not valid, so gates are blocked">
          <Stack space="space.100">
            <Text>Every gate blocks until this is corrected: {blocking.map(labelOf).join(', ')}. An override cannot cover it.</Text>
            {windowsUnreadable && (
              <Text>
                The stored change freezes cannot be read. Save policy does not change them. Clear them on the Change freezes
                tab, or use Reset to defaults. Either is recorded. If the value comes from the SHIPFENCE_POLICY variable,
                correct the variable instead: clearing and resetting change only the stored policy.
              </Text>
            )}
            {blocking.includes('maxUnfinishedIssues') && (
              <Text>
                The stored unfinished-work limit is not valid. On the Policy tab, enter a valid value or leave the field empty,
                then save. The field is marked. The change history records that an invalid value was replaced.
              </Text>
            )}
          </Stack>
        </SectionMessage>
      )}
      {defaulted.length > 0 && (
        <SectionMessage appearance="warning" title="Some stored values were not valid">
          <Text>Defaults are in use for: {defaulted.map(labelOf).join(', ')}. Save to replace them.</Text>
        </SectionMessage>
      )}
      {message && (
        <SectionMessage appearance={message.appearance}>
          <Text>{message.text}</Text>
        </SectionMessage>
      )}
      <Tabs id="sf-admin-tabs">
        <TabList>
          <Tab>Policy</Tab>
          <Tab>Change freezes</Tab>
          <Tab>Change history</Tab>
        </TabList>
        <TabPanel>
          <Box paddingBlockStart="space.200">
            <Stack space="space.300">
              <Stack space="space.100">
                <Heading size="small" as="h2">
                  Start from a preset
                </Heading>
                <RadioGroup name="sf-preset" options={PRESET_OPTIONS} value={preset} onChange={(e) => onPreset(e.target.value)} />
                <Text size="small" color="color.text.subtle">
                  Choosing a preset fills the fields below. Nothing changes until you save. Incident names, change freezes and
                  the release limit are not part of a preset.
                </Text>
              </Stack>
              <Heading size="small" as="h2">
                Settings
              </Heading>
              {SECTIONS.map((section) => (
                <Box key={section.title} xcss={card}>
                  <Stack space="space.150">
                    <Heading size="small" as="h3">
                      {section.title}
                    </Heading>
                    {section.fields.map((field) => (
                      <Field key={field.key} field={field} value={form[field.key]} invalid={invalid.includes(field.key)} storedInvalid={blocking.includes(field.key)} onChange={onChange} />
                    ))}
                  </Stack>
                </Box>
              ))}
              <Inline space="space.100" alignBlock="center">
                <LoadingButton appearance="primary" onClick={save} isLoading={busy === 'save'}>
                  Save policy
                </LoadingButton>
                <Button onClick={() => setConfirmReset(true)} isDisabled={busy !== null}>
                  Reset to defaults
                </Button>
                {unsaved && (
                  <Text size="small" color="color.text.warning">
                    Unsaved changes.
                  </Text>
                )}
              </Inline>
            </Stack>
          </Box>
        </TabPanel>
        <TabPanel>
          <Box paddingBlockStart="space.200">
            <FreezeTab windows={state.policy.freezeWindows} unreadable={windowsUnreadable} onSaved={onWindowsSaved} />
          </Box>
        </TabPanel>
        <TabPanel>
          <Box paddingBlockStart="space.200">
            <History history={state.history} />
          </Box>
        </TabPanel>
      </Tabs>
      <ModalTransition>
        {confirmReset && (
          <Confirm
            title="Reset to defaults?"
            body="The stored policy is removed, and every stored change freeze window is deleted with it. This is the only action that clears all windows at once. Defaults and the SHIPFENCE_POLICY variable apply to the next gate run. The change is recorded."
            action="Reset to defaults"
            busy={busy === 'reset'}
            onConfirm={reset}
            onClose={() => setConfirmReset(false)}
          />
        )}
      </ModalTransition>
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

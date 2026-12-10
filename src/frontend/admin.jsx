import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  DynamicTable,
  Heading,
  Inline,
  Label,
  LoadingButton,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  Textfield,
  Toggle,
  User,
} from '@forge/react';
import { invoke } from '@forge/bridge';

// Field order is the order on the page. Help text says what a looser value means.
const SECTIONS = [
  {
    title: 'Blockers',
    fields: [
      { key: 'maxOpenBlockers', type: 'number', label: 'Open blockers allowed', help: '0 blocks on any open blocker.' },
      { key: 'blockerPriorities', type: 'list', label: 'Blocker priorities', help: 'Comma-separated priority names.' },
      { key: 'blockerLabels', type: 'list', label: 'Blocker labels', help: 'Comma-separated labels.' },
    ],
  },
  {
    title: 'Incidents',
    fields: [
      { key: 'checkIncidents', type: 'toggle', label: 'Check incidents', help: 'Off: the incident rule is skipped. Use this on a site with no incident issue type.' },
      { key: 'blockOnActiveP1', type: 'toggle', label: 'Block on an active P1 incident' },
      { key: 'warnOnActiveP2', type: 'toggle', label: 'Warn on an active P2 incident' },
      { key: 'incidentIssueTypes', type: 'list', label: 'Incident issue types', help: 'Comma-separated issue type names.' },
      { key: 'incidentProjectKeys', type: 'list', label: 'Incident projects', help: 'Comma-separated project keys. Empty searches all projects.' },
    ],
  },
  {
    title: 'Runbook',
    fields: [
      { key: 'requireRollbackRunbook', type: 'toggle', label: 'Require a rollback runbook' },
      { key: 'maxStaleDocDays', type: 'number', label: 'Runbook is stale after (days)' },
    ],
  },
  {
    title: 'Overrides and failures',
    fields: [
      { key: 'allowOverrides', type: 'toggle', label: 'Allow audited overrides' },
      { key: 'allowMcpOverrides', type: 'toggle', label: 'Allow overrides through MCP', help: 'Off: overrides only from the Jira issue panel.' },
      { key: 'maxOverrideHours', type: 'number', label: 'Longest override (hours)' },
      { key: 'failClosed', type: 'toggle', label: 'Block when a source cannot be read', help: 'Off: an unreadable source only warns.' },
    ],
  },
];

const toForm = (policy) => {
  const form = {};
  for (const [key, value] of Object.entries(policy)) form[key] = Array.isArray(value) ? value.join(', ') : typeof value === 'number' ? String(value) : value;
  return form;
};

const show = (v) => (Array.isArray(v) ? (v.length ? v.join(', ') : '(none)') : String(v));

async function call(name, payload) {
  try {
    return await invoke(name, payload);
  } catch {
    return { ok: false, error: 'ShipFence could not reach the app. Try again.', invalid: [] };
  }
}

function Field({ field, value, invalid, onChange }) {
  const id = `sf-${field.key}`;
  if (field.type === 'toggle') {
    return (
      <Stack space="space.0">
        <Inline space="space.100" alignBlock="center">
          <Toggle id={id} isChecked={value === true} onChange={(e) => onChange(field.key, e.target.checked)} />
          <Label labelFor={id}>{field.label}</Label>
        </Inline>
        {field.help && <Text size="small">{field.help}</Text>}
      </Stack>
    );
  }
  return (
    <Stack space="space.0">
      <Label labelFor={id}>{field.label}</Label>
      <Textfield id={id} value={value ?? ''} isInvalid={invalid} onChange={(e) => onChange(field.key, e.target.value)} />
      {invalid && <Text size="small">This value is not valid.</Text>}
      {field.help && <Text size="small">{field.help}</Text>}
    </Stack>
  );
}

function History({ history }) {
  if (!history.length) return <Text>No policy changes recorded yet.</Text>;
  const rows = history.map((h, i) => ({
    key: `${h.at}-${i}`,
    cells: [
      { key: 'at', content: <Text>{h.at}</Text> },
      { key: 'by', content: h.by ? <User accountId={h.by} /> : <Text>unknown</Text> },
      {
        key: 'changes',
        content: (
          <Stack space="space.050">
            {h.changes.map((c) => (
              <Text key={c.key}>
                {c.key}: {show(c.from)} to {show(c.to)}
              </Text>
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

function App() {
  const [state, setState] = useState(null);
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(null);
  const [message, setMessage] = useState(null);
  const [invalid, setInvalid] = useState([]);

  const apply = (res, okText) => {
    setBusy(null);
    if (res.ok) {
      setState(res.data);
      setForm(toForm(res.data.policy));
      setInvalid([]);
      setMessage(okText ? { appearance: 'success', text: okText } : null);
    } else {
      setInvalid(res.invalid || []);
      setMessage({ appearance: 'error', text: res.error });
    }
  };

  useEffect(() => {
    call('getPolicy').then((res) => apply(res, null));
  }, []);

  if (!state && !message) return <Spinner label="Loading policy" />;
  if (!state) {
    return (
      <SectionMessage appearance="error" title="Policy not available">
        <Text>{message.text}</Text>
      </SectionMessage>
    );
  }

  const onChange = (key, value) => setForm((f) => ({ ...f, [key]: value }));
  const save = async () => {
    setBusy('save');
    apply(await call('savePolicy', { policy: form }), 'Policy saved. It applies to the next gate run.');
  };
  const reset = async () => {
    setBusy('reset');
    apply(await call('resetPolicy'), 'Stored policy removed. Defaults and the SHIPFENCE_POLICY variable apply.');
  };

  return (
    <Stack space="space.300">
      <Text>
        These thresholds decide every ShipFence verdict on this site. The gate is deterministic: the same Jira and Confluence
        data with the same policy always gives the same verdict. Every change is recorded below.
      </Text>
      {state.invalid.length > 0 && (
        <SectionMessage appearance="warning" title="Some stored values were not valid">
          <Text>Defaults are in use for: {state.invalid.join(', ')}. Save to replace them.</Text>
        </SectionMessage>
      )}
      {message && (
        <SectionMessage appearance={message.appearance}>
          <Text>{message.text}</Text>
        </SectionMessage>
      )}
      {SECTIONS.map((section) => (
        <Box key={section.title}>
          <Stack space="space.150">
            <Heading size="small">{section.title}</Heading>
            {section.fields.map((field) => (
              <Field key={field.key} field={field} value={form[field.key]} invalid={invalid.includes(field.key)} onChange={onChange} />
            ))}
          </Stack>
        </Box>
      ))}
      <Inline space="space.100">
        <LoadingButton appearance="primary" onClick={save} isLoading={busy === 'save'}>
          Save policy
        </LoadingButton>
        <Button onClick={reset} isDisabled={busy !== null}>
          Reset to defaults
        </Button>
      </Inline>
      <Heading size="small">Change history</Heading>
      <History history={state.history} />
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

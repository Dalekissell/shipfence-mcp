import React, { useCallback, useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  DynamicTable,
  Inline,
  Label,
  Link,
  LoadingButton,
  Lozenge,
  SectionMessage,
  Spinner,
  Stack,
  Text,
  TextArea,
  Textfield,
} from '@forge/react';
import { invoke } from '@forge/bridge';

const BANNER = {
  BLOCK: { appearance: 'error', title: 'BLOCKED' },
  WARN: { appearance: 'warning', title: 'WARN' },
  PASS: { appearance: 'success', title: 'CLEAR TO SHIP' },
};
const LOZENGE = { BLOCK: 'removed', WARN: 'moved', PASS: 'success' };
const RULE_NAMES = {
  NO_OPEN_BLOCKERS: 'No open blockers',
  NO_ACTIVE_INCIDENTS: 'No active incidents',
  RUNBOOK_FRESHNESS: 'Rollback runbook fresh',
  OVERRIDE_CHECK: 'Override check',
};

// The bridge rejects on network or platform errors; the panel shows those as a failed run.
async function call(name, payload) {
  try {
    return await invoke(name, payload);
  } catch {
    return { ok: false, error: 'ShipFence could not reach the app. Try again.' };
  }
}

function Banner({ gate }) {
  const b = BANNER[gate.verdict];
  const failing = gate.failedRules.length;
  const title = gate.override ? 'CLEAR TO SHIP (OVERRIDDEN)' : b.title;
  return (
    <SectionMessage appearance={b.appearance} title={title}>
      <Text>
        Score {gate.score}/100 · {failing} failing rule{failing === 1 ? '' : 's'} · {gate.warnings.length} warning
        {gate.warnings.length === 1 ? '' : 's'}
      </Text>
      {gate.override && (
        <Text>
          Override by {gate.override.approver} until {gate.override.expiresAt}. Raw verdict: {gate.rawVerdict}.
        </Text>
      )}
    </SectionMessage>
  );
}

function EvidenceTable({ gate }) {
  const linksByRule = {};
  for (const r of gate.rules) linksByRule[r.rule] = r.evidence || [];
  const rows = gate.rules.map((r) => ({
    key: r.rule,
    cells: [
      { key: 'rule', content: <Text>{RULE_NAMES[r.rule] || r.rule}</Text> },
      { key: 'status', content: <Lozenge appearance={LOZENGE[r.status]}>{r.status}</Lozenge> },
      {
        key: 'detail',
        content: (
          <Stack space="space.050">
            <Text>{r.message}</Text>
            {linksByRule[r.rule].slice(0, 5).map((e) =>
              e.url ? (
                <Link key={e.url} href={e.url} openNewTab>
                  {e.label}
                </Link>
              ) : (
                <Text key={e.label}>{e.label}</Text>
              ),
            )}
          </Stack>
        ),
      },
    ],
  }));
  return (
    <DynamicTable
      caption="Policy rules"
      head={{
        cells: [
          { key: 'rule', content: 'Rule' },
          { key: 'status', content: 'Status' },
          { key: 'detail', content: 'Evidence' },
        ],
      }}
      rows={rows}
    />
  );
}

function OverrideForm({ onDone }) {
  const [approver, setApprover] = useState('');
  const [reason, setReason] = useState('');
  const [hours, setHours] = useState('4');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  const submit = async () => {
    setSaving(true);
    setError(null);
    const res = await call('override', { approver, reason, expiresHours: Number(hours) });
    setSaving(false);
    if (res.ok) onDone();
    else setError(res.error);
  };

  return (
    <Box padding="space.100" backgroundColor="color.background.neutral">
      <Stack space="space.100">
        <Text weight="bold">Log audited override</Text>
        <Text>Covers only the failures shown above. Any new failure blocks the gate again.</Text>
        {error && (
          <SectionMessage appearance="error">
            <Text>{error}</Text>
          </SectionMessage>
        )}
        <Inline space="space.100" shouldWrap>
          <Stack>
            <Label labelFor="sf-approver">Approver</Label>
            <Textfield id="sf-approver" value={approver} onChange={(e) => setApprover(e.target.value)} />
          </Stack>
          <Stack>
            <Label labelFor="sf-hours">Expires in hours</Label>
            <Textfield id="sf-hours" type="number" value={hours} onChange={(e) => setHours(e.target.value)} />
          </Stack>
        </Inline>
        <Label labelFor="sf-reason">Reason (10 or more characters)</Label>
        <TextArea id="sf-reason" value={reason} onChange={(e) => setReason(e.target.value)} />
        <Inline>
          <LoadingButton appearance="warning" onClick={submit} isLoading={saving}>
            Record override
          </LoadingButton>
        </Inline>
      </Stack>
    </Box>
  );
}

// What was checked, so nobody has to guess which release or service the verdict is about.
function ScopeLine({ scope }) {
  if (!scope) return null;
  const parts = [scope.issueKey || scope.projectKey];
  parts.push(scope.releaseTag ? `release ${scope.releaseTag}` : 'all open issues in the project');
  parts.push(scope.serviceName ? `service ${scope.serviceName}` : 'any service');
  return <Text size="small">Checked: {parts.join(' · ')}</Text>;
}

// An unreadable source can never be overridden, so the form is not offered for it.
const canOverride = (gate) =>
  gate.policy.allowOverrides && gate.rules.every((r) => r.status !== 'BLOCK' || r.code !== 'SOURCE_UNAVAILABLE');

function App() {
  const [gate, setGate] = useState(null);
  const [error, setError] = useState(null);
  const [running, setRunning] = useState(false);

  const run = useCallback(async () => {
    setRunning(true);
    setError(null);
    const res = await call('evaluate');
    setRunning(false);
    if (res.ok) setGate(res.data);
    else setError(res.error);
  }, []);

  useEffect(() => {
    run();
  }, [run]);

  if (!gate && !error) return <Spinner label="Evaluating release gate" />;

  return (
    <Stack space="space.150">
      {error && (
        <SectionMessage appearance="error" title="BLOCKED: gate could not run">
          <Text>{error}</Text>
        </SectionMessage>
      )}
      {gate && <Banner gate={gate} />}
      {gate && <ScopeLine scope={gate.scope} />}
      {gate && <EvidenceTable gate={gate} />}
      <Inline space="space.100" alignBlock="center">
        <LoadingButton appearance="primary" onClick={run} isLoading={running}>
          Re-run gate
        </LoadingButton>
        {gate && <Text size="small">Evaluated {gate.evaluatedAt} · deterministic policy, no AI in the verdict</Text>}
      </Inline>
      {gate && gate.verdict === 'BLOCK' && canOverride(gate) && <OverrideForm onDone={run} />}
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

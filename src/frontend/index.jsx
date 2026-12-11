import React, { useCallback, useEffect, useRef, useState } from 'react';
import ForgeReconciler, { Stack } from '@forge/react';
import { invoke, showFlag } from '@forge/bridge';
import { GateDetail } from './gate-detail.jsx';
import { utcLabel } from '../policy/panel.js';

// The bridge rejects on network or platform errors; the panel shows those as a failed run.
async function call(name, payload) {
  try {
    return await invoke(name, payload);
  } catch {
    return { ok: false, code: 'ERROR', error: 'ShipFence could not reach the app. Try again.' };
  }
}

// A flag is a courtesy. If the host cannot show one, the slab changing colour says the same.
function flagOverrideRecorded(expiresAt) {
  try {
    showFlag({
      id: `sf-override-${expiresAt}`,
      title: 'Override recorded',
      description: `Ends ${utcLabel(expiresAt)}. The audit comment is on the issue.`,
      type: 'success',
      isAutoDismiss: true,
    });
  } catch {
    // Nothing to do: the override is recorded either way.
  }
}

function App() {
  const [gate, setGate] = useState(null);
  const [failure, setFailure] = useState(null);
  const [running, setRunning] = useState(false);
  const [history, setHistory] = useState({ status: 'loading', data: null });

  // Replies can come back out of order. Each read is numbered, and a reply that is not from
  // the newest read of its kind is dropped, so an older answer never replaces a newer one.
  const latestRun = useRef(0);
  const latestHistory = useRef(0);

  // History is read after the run, so the state that run recorded is in it. A history
  // failure is shown in the History tab and never changes what the slab says.
  const loadHistory = useCallback(async () => {
    latestHistory.current += 1;
    const mine = latestHistory.current;
    const res = await call('history');
    if (mine !== latestHistory.current) return;
    if (res.ok) setHistory({ status: 'ready', data: res.data });
    else setHistory({ status: res.code === 'FORBIDDEN' ? 'forbidden' : 'error', data: null });
  }, []);

  const run = useCallback(async () => {
    latestRun.current += 1;
    const mine = latestRun.current;
    setRunning(true);
    const res = await call('evaluate');
    if (mine !== latestRun.current) return;
    setRunning(false);
    if (res.ok) {
      setFailure(null);
      setGate(res.data);
      loadHistory();
    } else {
      // No answer is not a pass: the last verdict is not left on screen as if it were current.
      setGate(null);
      setFailure({ error: res.error, code: res.code });
    }
  }, [loadHistory]);

  useEffect(() => {
    run();
  }, [run]);

  const recordOverride = async (form) => {
    const res = await call('override', form);
    if (res.ok) {
      flagOverrideRecorded(res.data.expiresAt);
      run();
    }
    return res;
  };

  return (
    <Stack space="space.150">
      <GateDetail
        gate={gate}
        error={failure ? failure.error : null}
        errorCode={failure ? failure.code : null}
        running={running}
        history={history}
        onRun={run}
        onRecordOverride={recordOverride}
      />
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

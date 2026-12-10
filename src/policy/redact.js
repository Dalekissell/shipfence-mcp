// Limits the evidence text a caller receives. The gate always reads Jira and Confluence as
// the app, so that the verdict is complete and the same for everyone. The app can see more
// than the caller, so text from those reads is shown only where the caller's own access was
// confirmed, issue by issue (`visibleIds`).
//
// Always returned: verdict, score, rule statuses, counts, issue keys, severities and links.
// Links are permission-checked by Jira and Confluence when opened.
// Returned only for issues in `visibleIds`: the issue summary.
// Never returned: Confluence page titles (there is no per-caller check for them here).
// The override reason is returned only when the gated issue itself is visible.
// Pure: no Forge imports.

export function evidenceIssueKeys(result) {
  const keys = new Set();
  for (const r of result.rules) {
    if (r.rule === 'RUNBOOK_FRESHNESS') continue;
    for (const e of r.evidence) keys.add(String(e.id));
  }
  return [...keys].sort();
}

export function redactForCaller(result, { visibleIds, targetVisible = false }) {
  const visible = visibleIds instanceof Set ? visibleIds : new Set(visibleIds || []);
  let hidden = false;
  const labelFor = (rule, e) => {
    if (rule !== 'RUNBOOK_FRESHNESS' && visible.has(String(e.id))) return e.label;
    hidden = true;
    return e.safeLabel ?? String(e.id);
  };

  const rules = result.rules.map((r) => ({
    ...r,
    message: r.rule === 'OVERRIDE_CHECK' && result.override && !targetVisible ? 'Audited override on file.' : r.message,
    evidence: r.evidence.map((e) => ({ id: e.id, label: labelFor(r.rule, e), url: e.url })),
  }));
  const byUrl = new Map();
  for (const r of rules) for (const e of r.evidence) if (e.url) byUrl.set(e.url, e.label);

  return {
    ...result,
    rules,
    evidenceLinks: result.evidenceLinks.map((l) => ({ ...l, label: byUrl.get(l.url) ?? l.label })),
    override: result.override && !targetVisible ? { ...result.override, reason: null, recordedBy: null } : result.override,
    evidenceRedacted: hidden,
  };
}

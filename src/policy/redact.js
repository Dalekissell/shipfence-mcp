// Limits the evidence text a caller receives. The gate always reads Jira and Confluence as
// the app, so that the verdict is complete and the same for everyone. The app can see more
// than the caller, so text from those reads is shown only where the caller's own access was
// confirmed, issue by issue (`visibleIds`).
//
// Always returned: verdict, score, rule statuses, counts, issue keys, severities and links.
// Links are permission-checked by Jira and Confluence when opened.
// Returned only for issues in `visibleIds`: the issue summary.
// Never returned: Confluence page titles (there is no per-caller check for them here).
// Always returned: change freeze window names and times. They are policy, which every
// caller may read (get-policy-rules), not product data.
// The override reason is returned only when the gated issue itself is visible.
//
// Each evidence item says what it is (`kind`: issue, page or window). Only `issue` ids are
// Jira issue keys, so only they are ever sent to a visibility check. An item of an unknown
// kind is treated like a page: its text is withheld.
// Pure: no Forge imports.

export function evidenceIssueKeys(result) {
  const keys = new Set();
  for (const r of result.rules) {
    for (const e of r.evidence) if (e.kind === 'issue') keys.add(String(e.id));
  }
  return [...keys].sort();
}

export function redactForCaller(result, { visibleIds, targetVisible = false }) {
  const visible = visibleIds instanceof Set ? visibleIds : new Set(visibleIds || []);
  let hidden = false;
  let hiddenIssue = false;
  const labelFor = (e) => {
    if (e.kind === 'window') return e.label;
    if (e.kind === 'issue' && visible.has(String(e.id))) return e.label;
    hidden = true;
    if (e.kind === 'issue') hiddenIssue = true;
    return e.safeLabel ?? String(e.id);
  };

  const rules = result.rules.map((r) => ({
    ...r,
    message: r.rule === 'OVERRIDE_CHECK' && result.override && !targetVisible ? 'Audited override on file.' : r.message,
    evidence: r.evidence.map((e) => ({ kind: e.kind, id: e.id, label: labelFor(e), url: e.url })),
  }));
  const byUrl = new Map();
  for (const r of rules) for (const e of r.evidence) if (e.url) byUrl.set(e.url, e.label);

  return {
    ...result,
    rules,
    evidenceLinks: result.evidenceLinks.map((l) => ({ ...l, label: byUrl.get(l.url) ?? l.label })),
    override: result.override && !targetVisible ? { ...result.override, reason: null, recordedBy: null } : result.override,
    evidenceRedacted: hidden,
    // True only when an issue's text was withheld. Page titles are withheld from everyone,
    // so `evidenceRedacted` alone cannot tell a screen whether to say "you cannot open these".
    issueTextRedacted: hiddenIssue,
  };
}

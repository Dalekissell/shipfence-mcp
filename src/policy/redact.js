// Limits what an MCP caller sees. MCP actions read Jira and Confluence as the app, which
// can see more than the caller. The verdict, rule statuses, counts, issue keys and links
// are always returned (links are permission-checked by Jira and Confluence when opened).
// Issue summaries are returned only for the gated project, and only when the caller is
// verified to have Browse Projects there. Page titles and override reasons need the same.
// Pure: no Forge imports.

export function redactForCaller(result, { projectKey, verified }) {
  const mayRead = (rule, id) =>
    verified && rule !== 'RUNBOOK_FRESHNESS' && String(id).toUpperCase().startsWith(`${projectKey}-`);
  const labelFor = (rule, e) => (mayRead(rule, e.id) ? e.label : e.safeLabel ?? String(e.id));

  const rules = result.rules.map((r) => ({
    ...r,
    message: r.rule === 'OVERRIDE_CHECK' && result.override && !verified ? 'Audited override on file.' : r.message,
    evidence: r.evidence.map((e) => ({ id: e.id, label: labelFor(r.rule, e), url: e.url })),
  }));
  const byUrl = new Map();
  for (const r of rules) for (const e of r.evidence) if (e.url) byUrl.set(e.url, e.label);

  return {
    ...result,
    rules,
    evidenceLinks: result.evidenceLinks.map((l) => ({ ...l, label: byUrl.get(l.url) ?? l.label })),
    override: result.override && !verified ? { ...result.override, reason: null } : result.override,
    evidenceRedacted: !verified,
  };
}

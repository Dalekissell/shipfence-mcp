// Builds the Jira audit-trail comment for an override, in Atlassian Document Format.
// Pure: no Forge imports.

const text = (t, marks) => (marks ? { type: 'text', text: t, marks } : { type: 'text', text: t });
const bold = (t) => text(t, [{ type: 'strong' }]);
const para = (...content) => ({ type: 'paragraph', content });

export function overrideAuditAdf(override, { recordedBy, gate } = {}) {
  const rows = [
    ['Override ID', override.id],
    ['Target', override.target],
    ['Approver', override.approver],
    ['Reason', override.reason],
    ['Valid from (UTC)', override.createdAt],
    ['Expires (UTC)', override.expiresAt],
    ['Recorded by', recordedBy ? `account ${recordedBy}` : 'unknown'],
  ];
  if (gate) {
    rows.push(['Gate at time of override', `${gate.rawVerdict} (score ${gate.score})`]);
    if (gate.failedRules?.length) rows.push(['Failed rules', gate.failedRules.map((r) => r.rule).join(', ')]);
  }
  return {
    type: 'doc',
    version: 1,
    content: [
      {
        type: 'panel',
        attrs: { panelType: 'warning' },
        content: [para(bold('ShipFence gate override recorded. '), text('This is a time-boxed, audited exception.'))],
      },
      {
        type: 'bulletList',
        content: rows.map(([k, v]) => ({ type: 'listItem', content: [para(bold(`${k}: `), text(String(v)))] })),
      },
    ],
  };
}

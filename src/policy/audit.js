// Builds the Jira audit-trail comment for an override, in Atlassian Document Format.
// Pure: no Forge imports.

const text = (t, marks) => (marks ? { type: 'text', text: t, marks } : { type: 'text', text: t });
const bold = (t) => text(t, [{ type: 'strong' }]);
const para = (...content) => ({ type: 'paragraph', content });
const item = (...content) => ({ type: 'listItem', content: [para(...content)] });

/**
 * `receipt` is the fingerprint of the gate run the override excuses. Pass it only when that
 * run's record is stored and pinned (lib/gate.js), so the comment never cites a record that
 * is not kept.
 */
export function overrideAuditAdf(override, { recordedBy, gate, receipt } = {}) {
  const rows = [
    ['Override ID', override.id],
    ['Target', override.target],
    ['Approver (as stated)', override.approver],
    ['Reason', override.reason],
    ['Valid from (UTC)', override.createdAt],
    ['Expires (UTC)', override.expiresAt],
  ].map(([k, v]) => item(bold(`${k}: `), text(String(v))));

  // A mention renders the real Jira user, so the stated approver can be compared with it.
  rows.push(
    recordedBy
      ? item(bold('Recorded by: '), { type: 'mention', attrs: { id: String(recordedBy) } })
      : item(bold('Recorded by: '), text('unknown')),
  );
  if (gate) {
    rows.push(item(bold('Gate at time of override: '), text(`${gate.rawVerdict} (score ${gate.score})`)));
    rows.push(
      typeof receipt === 'string' && receipt !== ''
        ? item(bold('Gate receipt: '), text(`${receipt} (fingerprint of that run, verifiable in ShipFence)`))
        : item(bold('Gate receipt: '), text('none kept for this run')),
    );
  }
  for (const c of override.covers || []) {
    const ids = c.ids.length ? `: ${c.ids.join(', ')}` : '';
    rows.push(item(bold('Covers: '), text(`${c.rule} (${c.code})${ids}`)));
  }

  return {
    type: 'doc',
    version: 1,
    content: [
      {
        type: 'panel',
        attrs: { panelType: 'warning' },
        content: [
          para(
            bold('ShipFence gate override recorded. '),
            text('This is a time-boxed, audited exception. It covers only the failures listed below; any new failure blocks the gate again.'),
          ),
        ],
      },
      { type: 'bulletList', content: rows },
    ],
  };
}

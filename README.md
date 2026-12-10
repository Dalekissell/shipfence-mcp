# ShipFence MCP

ShipFence MCP is an Atlassian Forge app for Jira, Jira Service Management and Confluence. It decides whether a release is ready to ship. It returns PASS, WARN or BLOCK with a score, the failing rules and links to the evidence.

For one Jira issue or project, ShipFence reads three things: open blocker issues, active incidents for the service, and the rollback runbook in Confluence. It shows the verdict in a Jira issue panel. It also exposes the same check as a Rovo MCP server, so Claude Code and other MCP clients can ask for a verdict before they open a pull request, merge, or deploy.

Entered in Atlassian Codegeist 2026, category Apps for Software Teams, with the bonus for Best App with Atlassian MCP.

## Why deterministic

The verdict comes from fixed rules and fixed numbers. No language model decides pass, warn or block. The same Jira and Confluence data and the same policy give the same verdict.

The policy engine (`src/policy`) is pure code. It makes no network calls and reads no clock. The caller passes the time in. A client can ask for a verdict, but it cannot change the rules.

## How the gate decides

| Rule | BLOCK when | WARN when |
|---|---|---|
| NO_OPEN_BLOCKERS | Open blocker issues exceed `maxOpenBlockers` (default 0). | Open blockers are within a non-zero `maxOpenBlockers` allowance. |
| NO_ACTIVE_INCIDENTS | An active P1 exists and `blockOnActiveP1` is true (default). | An active P2 exists and `warnOnActiveP2` is true (default). Or a P1 exists and `blockOnActiveP1` is false. |
| RUNBOOK_FRESHNESS | No rollback runbook is found and `requireRollbackRunbook` is true (default). | The freshest runbook is older than `maxStaleDocDays` (default 30). |
| OVERRIDE_CHECK | Never. It does not block. | Never. A valid override changes the verdict to PASS (see below). |

What the rules read:

- **Blockers.** Open issues (status category not Done) whose priority is in `blockerPriorities` (default Highest, Blocker), or that carry a label in `blockerLabels` (default `security-critical`). The search covers the project. With a release tag, only issues with that fix version count. With an issue key, issues linked to it also count, whatever their project or fix version.
- **Incidents.** Open issues whose issue type is named in `incidentIssueTypes` (default `Incident` and `[System] Incident`, the Jira Service Management names) and whose labels or components match the service name, or `service:<name>`. The Jira Service Management "Affected services" field is not read. On a site with no such issue type the rule passes, and its message says it was not checked (code `NO_INCIDENT_TYPE`). Severity comes from labels p1 to p4, sev1 to sev4, sev-1 or severity-1 (case-insensitive). Without such a label, priority sets it: Highest, Blocker and Critical are P1, High is P2, Medium is P3, Low and Lowest are P4.
- **Runbooks.** Confluence pages with the label `runbook` or `rollback`, or a title containing "runbook" or "rollback", that match the service name. The freshest page counts.

Fail closed: if Jira, the incident search or Confluence cannot be read, that rule returns BLOCK with the message "Could not verify". If `failClosed` is false, the rule returns WARN instead. Each Jira search reads every match, up to 1,000 issues. A search with more than 1,000 matches counts as unreadable, because a partial read could hide a blocker. Set a release tag, or `incidentProjectKeys`, to narrow it.

**Scope.** For an issue, the release tag is its first fix version and the service is its first `service:<name>` label, or else its first component. The issue's own values always win. A caller cannot pass a different service or release for that issue to narrow the check. A caller-supplied value is used only where the issue has none, and the result then carries a `SCOPE` warning. The scope that was checked is returned with every verdict.

With no service name, any active P1 or P2 incident counts and any runbook page satisfies the runbook rule. Give the issue a `service:<name>` label or a component to scope both.

**Score.** 100 minus 40 for each BLOCK rule and 15 for each WARN rule, clamped to 0 to 100. Only the three rules above score. OVERRIDE_CHECK never does.

**Verdict.** BLOCK if any rule blocks. Otherwise WARN if any rule warns. Otherwise PASS.

**Override.** A valid override for the issue key turns a BLOCK into PASS. The verdict label becomes `PASS (OVERRIDDEN)`. The raw verdict, score and failed rules are still returned. A WARN is never relabelled.

An override covers only the failures that blocked the gate when it was recorded: the same rule, for the same reason, with no new evidence. It is stored with that list. If a second blocker is opened, a P1 incident starts, or a source that was unreadable comes back and shows a real blocker, the gate blocks again and a new override is needed. An override cannot be recorded on a gate that is not blocked.

An unreadable source can never be overridden. Nobody can accept a risk they cannot see, and such an override would also excuse every later outage. Whether an unreadable source blocks at all is the `failClosed` policy setting.

## Architecture

- `manifest.yml`: the Jira issue panel (`shipfence-panel`), the Rovo MCP server (`shipfence-mcp`) with its three tools, the function handlers, and the scopes.
- `src/policy/`: pure logic, no Forge imports.
  - `engine.js`: the four rules, score, verdict and override check.
  - `defaults.js`: default policy and the normaliser for stored policy.
  - `inputs.js`: input allow-lists and the JQL and CQL builders.
  - `audit.js`: the override audit comment in Atlassian Document Format.
  - `redact.js`: limits the evidence text an MCP caller receives.
- `src/lib/gate.js`: `runGate` and `recordOverride`. The panel resolver and the MCP actions both call these. Both read Jira and Confluence as the app.
- `src/lib/sources.js`: Jira and Confluence calls. Each returns `{ ok, items, error }` and does not throw.
- `src/lib/store.js`: policy and overrides in Forge key-value storage.
- `src/resolvers/index.js`: the panel resolver. It checks the viewer's access and permissions as the viewing user.
- `src/mcp/actions.js`: the three MCP action handlers. They run as the app and check the caller's permissions themselves.
- `src/frontend/index.jsx`: the panel UI (UI Kit, native rendering).
- `test/`: 166 tests covering the engine, inputs, the audit comment, redaction, and the MCP actions and panel resolver against a fake Atlassian site.
- `scripts/lint-local.mjs`: offline lint and manifest check. `scripts/bundle-check.mjs`: offline build with the Forge CLI's bundler. `scripts/seed_demo.sh`: demo data.

## Setup

Requires Node 22.12 or later (see `engines` in `package.json`) and `@forge/cli` 13.3.0 or later.

1. Install the Forge CLI:

   ```bash
   npm install -g @forge/cli@latest
   ```

2. Install the project dependencies. The repo also pins `@forge/cli` as a dev dependency, so `npx forge` works after this step.

   ```bash
   npm install
   ```

3. Run the offline gate. It runs the tests, the Forge CLI's linters, and a build of the backend and the panel with the Forge CLI's bundler. It does not need a Forge login.

   ```bash
   npm run gate
   ```

4. Log in to Forge:

   ```bash
   forge login
   ```

5. Register the app. This replaces the placeholder app ID in `manifest.yml` with your own.

   ```bash
   forge register
   ```

6. Run the Forge linter:

   ```bash
   forge lint
   ```

7. Deploy:

   ```bash
   forge deploy
   ```

8. Install on your site, for Jira and then for Confluence. Confluence search needs the second install.

   ```bash
   forge install --site <site>.atlassian.net --product jira
   forge install --site <site>.atlassian.net --product confluence
   ```

## Enable the MCP tools for external clients

External MCP access is off by default. A site or organization admin turns it on, per site:

1. Open admin.atlassian.com.
2. Go to Apps, then Sites, then your site, then Connected apps.
3. Select ShipFence MCP and open its app details.
4. Under Tools, turn on the three tools.

The `rovo:mcp` module is a Preview feature. If the menu names differ, check the [Atlassian reference](https://developer.atlassian.com/platform/forge/manifest-reference/modules/rovo-mcp/).

## Connect Claude Code

`<appId>` is the UUID at the end of `app.id` in `manifest.yml`, after `ari:cloud:ecosystem::app/`:

```bash
claude mcp add --transport http shipfence https://mcp.atlassian.com/forge/<appId>
```

Then run `/mcp` inside Claude Code and authenticate.

The skill that calls the gate is in `SKILL.md`.

## Policy configuration

Policy has three layers, lowest to highest:

1. Built-in defaults.
2. The `SHIPFENCE_POLICY` Forge variable, a JSON object.
3. The policy saved in app storage under `policy:v1`. The code in this repo has no action or panel control that writes this layer.

Keys and defaults:

| Key | Default | Meaning |
|---|---|---|
| `maxOpenBlockers` | `0` | Open blocker issues allowed before BLOCK. |
| `blockerPriorities` | `["Highest", "Blocker"]` | Priorities that count as blockers. |
| `blockerLabels` | `["security-critical"]` | Labels that count as blockers. |
| `blockOnActiveP1` | `true` | Active P1 incident blocks. |
| `warnOnActiveP2` | `true` | Active P2 incident warns. |
| `requireRollbackRunbook` | `true` | No runbook found blocks. |
| `maxStaleDocDays` | `30` | Runbook older than this many days warns. |
| `allowOverrides` | `true` | Allow audited overrides. |
| `maxOverrideHours` | `72` | Longest override, in hours. |
| `allowMcpOverrides` | `true` | Allow `record-gate-override` through MCP. Set to `false` to allow overrides from the Jira panel only. |
| `failClosed` | `true` | Unreadable sources block instead of warn. |
| `incidentProjectKeys` | `[]` | Projects to search for incidents. Empty means all projects. |
| `incidentIssueTypes` | `["Incident", "[System] Incident"]` | Issue type names that count as incidents. |

Invalid values fall back to the default for that key. The gate then returns a `POLICY_CONFIG` warning, so a bad edit cannot loosen the gate without notice. A `SHIPFENCE_POLICY` value that is not valid JSON is ignored, and the app logs a warning.

Example. Set a 14-day runbook limit, then redeploy:

```bash
forge variables set SHIPFENCE_POLICY '{"maxStaleDocDays":14}'
forge deploy
```

## Security notes

- **One verdict for everyone.** The gate always reads Jira and Confluence as the app (`api.asApp()`), from the panel and from MCP. The verdict does not depend on what one person can see, so a hidden issue cannot turn a BLOCK into a PASS. A remote MCP client also has no per-user consent for the app, so `asUser()` would fail there.
- **The app can see more than the caller, so text is checked per caller.** Every caller gets the verdict, score, rule statuses, issue keys, severities and links. Links are permission-checked by Jira and Confluence when opened. An issue summary is returned only when that caller can browse that issue. The panel asks Jira as the viewer. The MCP action asks Jira about the caller's account, for up to 10 evidence issues. Issue security levels are respected by both. Confluence page titles are never returned. `evidenceRedacted: true` means something was withheld.
- **MCP callers must be identified.** The caller's account ID is taken only from the Forge invocation context, never from the request payload. A caller with no account ID, a caller without Browse Projects on the gated issue or project, and a caller whose permission lookup fails are all refused with `verdict: BLOCK`.
- **Fail closed.** An unreadable or oversized source is a BLOCK by default. Any error in an MCP call returns `verdict: BLOCK`. Error messages name the source and the HTTP status only.
- **Override permission.** In the Jira panel the viewer needs Edit Issues on the issue, checked as the viewer. Through MCP the bar is higher, because the agent being gated can reach that tool: the caller needs Administer Projects, and `allowMcpOverrides: false` turns the tool off. The override is always computed from the issue's own scope.
- **Overrides are scoped, audited and time-boxed.** Each override applies to one issue key, covers only the failures listed in it, and lasts 1 to `maxOverrideHours` hours. The audit comment is posted before the override is saved. If the comment fails, nothing is saved. If saving fails, the gate stays closed. Expired records stay in storage as the audit trail.
- **The approver is free text.** The code does not check that the named approver is the caller. The audit comment therefore also mentions the Jira user who recorded it. The stored record and every later verdict carry that account ID as `recordedBy`.
- **Input allow-listing.** Project keys, issue keys, service names and release tags are checked against patterns before they reach JQL or CQL. Values are also quoted. Issue types go into JQL by numeric ID. The panel takes its issue key from the Forge context, not from the browser.
- **No payloads in logs.** The app logs error names and HTTP status codes only. Response bodies are not logged or returned.
- **Scopes and why.**
  - `read:jira-work`, `write:jira-work`: search issues, read fields and issue types, check the viewer's access and permission, and post the override audit comment.
  - `read:confluence-content.summary`, `read:confluence-content.all`, `search:confluence`: CQL search for runbook pages. The code reads page titles, dates and links.
  - `read:jira-user`: the caller permission checks on the MCP path (Browse Projects, Administer Projects).
  - `storage:app`: policy and override records.

## Known limits

- The gate sees what the app can see. An issue security scheme or a Confluence space restriction that excludes the app hides those items from the gate.
- The MCP permission checks use Jira's "find users with permissions" lookup as the app. If the app cannot use it on a site, MCP calls are refused. The Jira panel does not depend on it.
- The `rovo:mcp` module is a Preview feature and may change.
- The stored policy layer has no editing screen in this version. Use the `SHIPFENCE_POLICY` variable.
- Incident matching uses labels and components, not the "Affected services" field.

## Judges

Installation link: <paste link here>

Five-minute path:

1. Install the app from the installation link above. Or follow the install steps in Setup.
2. Seed the demo data. See `DEMO_SCRIPT.md` for the script and the stale-runbook setup.
3. Open the payments release issue in the SHIP project. The ShipFence panel shows BLOCKED.
4. In Claude Code, run `/shipfence-check` on that issue. The check returns BLOCKED. Fix the security bug and run it again. It returns PASS.

Without the stale-runbook setup in `DEMO_SCRIPT.md`, the checkout release shows PASS, not WARN.

## Demo data

`scripts/seed_demo.sh` creates three release scenarios in an existing Jira software project and Confluence space:

- Payments v2.4.0: BLOCK, because it has an open security-critical bug.
- Checkout v2.4.1: WARN, when its runbook is stale.
- Search v2.5.0: PASS.

Set the environment first. Never commit a real token.

```bash
export JIRA_SITE=yoursite.atlassian.net
export ATLASSIAN_EMAIL=you@example.com
export ATLASSIAN_API_TOKEN=<your-api-token>
./scripts/seed_demo.sh
```

Optional variables: `SHIP_PROJECT` (default `SHIP`), `CONFLUENCE_SPACE` (default `OPS`), `TASK_TYPE` (default `Task`), `BUG_TYPE` (default `Bug`). The script needs `curl` and `jq`. It labels everything `shipfence-demo`. It refuses to run while labelled issues exist. To reseed, delete them first. See `DEMO_SCRIPT.md` for the reset steps.

## License

MIT. See `LICENSE`.

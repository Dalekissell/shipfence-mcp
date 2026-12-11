# ShipFence MCP

ShipFence MCP is an Atlassian Forge app for Jira, Jira Service Management and Confluence. It decides whether a release is ready to ship. It returns PASS, WARN or BLOCK with a score, the failing rules and links to the evidence.

For one Jira issue or project, ShipFence reads three things: open blocker issues, active incidents for the service, and the rollback runbook in Confluence. It shows the verdict in a Jira issue panel, with one line saying what was checked, and can refuse a Jira workflow transition while a release is blocked. It also exposes the same check as a Rovo MCP server, so Claude Code and other MCP clients can ask for a verdict before they open a pull request, merge, or deploy. The same check is available as a Rovo agent in Rovo chat.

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
- **Incidents.** Open issues whose issue type is named in `incidentIssueTypes` (default `Incident` and `[System] Incident`, the Jira Service Management names) and whose labels or components match the service name, or `service:<name>`. The Jira Service Management "Affected services" field is not read. If no such issue type exists on the site, the gate cannot tell a site without incidents from a misspelt type name, so the rule never passes silently. It returns WARN with code `NO_INCIDENT_TYPE`. If `incidentProjectKeys` is set, it is treated as an unreadable source and fails closed. On a site that has no incident issue type, an admin turns the incident check off on the ShipFence policy page (`checkIncidents`). The rule then passes with code `INCIDENT_CHECK_OFF` and says it was not checked. Severity comes from labels p1 to p4, sev1 to sev4, sev-1 or severity-1 (case-insensitive). Without such a label, priority sets it: Highest, Blocker and Critical are P1, High is P2, Medium is P3, Low and Lowest are P4.
- **Runbooks.** Confluence pages with the label `runbook` or `rollback`, or a title containing "runbook" or "rollback", that match the service name. The freshest page counts.

Fail closed: if Jira, the incident search or Confluence cannot be read, that rule returns BLOCK with the message "Could not verify". If `failClosed` is false, the rule returns WARN instead. Each Jira search reads every match, up to 1,000 issues. A search with more than 1,000 matches counts as unreadable, because a partial read could hide a blocker. Set a release tag, or `incidentProjectKeys`, to narrow it.

**Scope.** For an issue, the release tag is its first fix version. The service is its first `service:<name>` label, or else its first component. The issue's own values are always used. A caller-supplied `releaseTag` or `serviceName` is ignored for an issue. If it differs from the issue's value, the result carries a `SCOPE` warning. An issue with no fix version is checked against all open issues in the project. If the gated issue cannot be read, the gate is blocked. A caller-supplied `releaseTag` or `serviceName` applies to project-level gates only, where the caller gives a project key and no issue key. The scope that was checked is returned with every verdict.

With no service name, any active P1 or P2 incident counts and any runbook page satisfies the runbook rule. Give the issue a `service:<name>` label or a component to scope both.

**Score.** 100 minus 40 for each BLOCK rule and 15 for each WARN rule, clamped to 0 to 100. Only the three rules above score. OVERRIDE_CHECK never does.

**Verdict.** BLOCK if any rule blocks. Otherwise WARN if any rule warns. Otherwise PASS.

**Override.** A valid override for the issue key turns a BLOCK into PASS. The verdict label becomes `PASS (OVERRIDDEN)`. The raw verdict, score and failed rules are still returned. A WARN is never relabelled.

An override covers only the failures that blocked the gate when it was recorded: the same rule, for the same reason, with no new evidence. It is stored with that list. If a second blocker is opened, a P1 incident starts, or a source that was unreadable comes back and shows a real blocker, the gate blocks again and a new override is needed. An override cannot be recorded on a gate that is not blocked.

An unreadable source can never be overridden. Nobody can accept a risk they cannot see, and such an override would also excuse every later outage. Whether an unreadable source blocks at all is the `failClosed` policy setting. The Jira panel does not offer the override form when a source could not be read and blocks the gate, or when `allowOverrides` is off.

## Architecture

- `manifest.yml`: the Jira issue panel (`shipfence-panel`), the Jira admin page (`shipfence-admin`), the Rovo agent (`shipfence-agent`), the Rovo MCP server (`shipfence-mcp`) with its three tools, the five function handlers, and the scopes.
- `src/policy/`: pure logic, no Forge imports.
  - `engine.js`: the four rules, score, verdict and override check.
  - `defaults.js`: default policy and the normaliser for stored policy.
  - `inputs.js`: input allow-lists and the JQL and CQL builders.
  - `admin.js`: policy form parsing, strict validation, the change diff and the change history.
  - `audit.js`: the override audit comment in Atlassian Document Format.
  - `redact.js`: limits the evidence text an MCP caller receives.
- `src/policy/remedy.js`: fixed wording for refusal messages. Pure: no Forge imports.
- `src/lib/gate.js`: `runGate` and `recordOverride`. The panel resolver and the MCP actions both call these. Both read Jira and Confluence as the app.
- `src/lib/sources.js`: Jira and Confluence calls. Each returns `{ ok, items, error }` and does not throw.
- `src/lib/store.js`: policy, policy change history and overrides in Forge key-value storage.
- `src/resolvers/index.js`: the panel resolver. It checks the viewer's access and permissions as the viewing user.
- `src/resolvers/admin.js`: the admin page resolver. Every call checks the Administer Jira permission as the viewer.
- `src/mcp/actions.js`: the three MCP action handlers. They run as the app and check the caller's permissions themselves.
- `src/workflow/validator.js`: the Jira workflow validator. It refuses a transition while the gate is BLOCK.
- `src/frontend/index.jsx`: the panel UI (UI Kit, native rendering).
- `src/frontend/admin.jsx`: the ShipFence policy admin page (UI Kit, native rendering).
- `test/`: 242 tests covering the engine, inputs, the audit comment, redaction, the MCP actions and panel resolver against a fake Atlassian site, the policy admin page (`test/admin.test.js`), and the workflow validator (`test/validator.test.js`).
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

7. Deploy to the development environment:

   ```bash
   forge deploy
   ```

8. Install on your site, for Jira and then for Confluence. The runbook rule reads Confluence, so without the second install every release is BLOCKED.

   ```bash
   forge install --site <site>.atlassian.net --product jira
   forge install --site <site>.atlassian.net --product confluence
   ```

### Production deploy and the installation link

An installation link for other sites needs a production deploy.

```bash
forge deploy -e production
```

Then in the [developer console](https://developer.atlassian.com/console/myapps/) open the app, go to Distribution, turn sharing on, and copy the installation link. See [Start sharing your app](https://developer.atlassian.com/platform/forge/distribute-your-apps/#start-sharing-your-app).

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

To make `/shipfence-check` available, install the skill from `SKILL.md` in this repo. Run these commands from the root of this repo.

To install it for yourself:

```bash
mkdir -p ~/.claude/skills/shipfence-check
```

```bash
cp SKILL.md ~/.claude/skills/shipfence-check/SKILL.md
```

To share it with one project only, copy `SKILL.md` to `.claude/skills/shipfence-check/SKILL.md` inside that project.

## Ask in Rovo chat

ShipFence also runs as a Rovo agent, named ShipFence. In Rovo chat inside Jira or Confluence, ask whether a release is clear to ship. If you are looking at a Jira issue, the agent is told to use that issue's key. Otherwise it asks for an issue key or a project key.

The agent can call `evaluate-release-gate` and `get-policy-rules` only. It has no override tool, by design. The verdict still comes only from the deterministic gate, and the agent reports it. Rovo must be available on the site.

Conversation starters:

- Is this release clear to ship?
- What is blocking this release?
- What are the ShipFence policy rules?

## Enforce in a Jira workflow

A Jira admin can add the validator "ShipFence release gate" to a workflow transition. While the gate for the issue being moved is BLOCKED, the validator tells Jira to refuse the transition, with a message giving the score, the blocking rules and up to three item keys per rule. The message never contains issue summaries or page titles.

Put it on the transition that means "ship", such as Done to Released, not on one that ordinary work uses, such as a shared Done or Create. The gate looks at the whole release, or the whole project when the issue has no fix version, and at anything linked to the issue. So on a shared transition every issue in the release is held back while any blocker is open.

An issue never blocks its own transition, so a single open blocker can still be closed. The panel and MCP tools still count it. Under the default policy, which allows no open blockers, two open blockers on a shared transition hold each other back. The ways out are an audited override, removing the blocker label, changing the priority, or moving the validator to the ship transition.

WARN and CLEAR TO SHIP let the transition through, and so does an audited override recorded in the issue panel. A new failure the override does not cover refuses the transition again.

The validator fails closed. If the gate cannot be run or takes longer than 15 seconds, it answers "refuse". It also refuses when a source cannot be read, unless the `failClosed` policy setting is off. What is not yet confirmed on a live site is listed under "Known limits".

The gate is read as the app, so the result does not depend on who moves the issue.

To add it, open the workflow editor, select the transition, add a validator and choose "ShipFence release gate". No configuration is needed. To stop enforcing it, remove that validator from the transition in the same editor. Menu wording in Jira can differ.

`jira:workflowValidator` with a function is a Preview feature in Forge ([Atlassian reference](https://developer.atlassian.com/platform/forge/manifest-reference/modules/jira-workflow-validator/)). It is not yet confirmed on a live site for team-managed projects, so use a company-managed project if the validator is not listed.

## Policy configuration

Policy has three layers, lowest to highest:

1. Built-in defaults.
2. The `SHIPFENCE_POLICY` Forge variable, a JSON object.
3. The policy saved in app storage under `policy:v1`. A Jira administrator edits it on the ShipFence policy page, see below.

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
| `checkIncidents` | `true` | Run the incident rule. Turn off on a site with no incident issue type. |
| `incidentProjectKeys` | `[]` | Projects to search for incidents. Empty means all projects. |
| `incidentIssueTypes` | `["Incident", "[System] Incident"]` | Issue type names that count as incidents. |

Invalid values fall back to the default for that key. The gate then returns a `POLICY_CONFIG` warning, so a bad edit cannot loosen the gate without notice. A `SHIPFENCE_POLICY` value that is not valid JSON is ignored, and the app logs a warning.

Example. Set a 14-day runbook limit, then redeploy:

```bash
forge variables set SHIPFENCE_POLICY '{"maxStaleDocDays":14}'
forge deploy
```

### Edit the policy in Jira

A Jira administrator edits the policy on the ShipFence policy page. Open Jira settings (the cog), then Apps. ShipFence policy is in the sidebar. The menu wording can differ by Jira version.

The settings are grouped as Blockers, Incidents, Runbook, and Overrides and failures. Use Save policy to save, or Reset to defaults.

- **Save is strict.** One invalid value rejects the whole save, and that field is marked. Numbers have ceilings: `maxOpenBlockers` up to 100, `maxStaleDocDays` up to 3650, `maxOverrideHours` up to 720. Lists hold up to 50 names.
- **Checked on every call.** Each resolver call checks the Administer Jira global permission for the viewer, on the server.
- **History first.** Each change is written to the change history before the policy itself is written. An entry gives the time, who made the change, and each setting's old and new value. Each change is stored as its own record, so two admins saving at once both leave an entry. Entries are never deleted. The page shows the newest 20.
- **Reset.** Reset to defaults removes the stored policy, so the `SHIPFENCE_POLICY` variable and the built-in defaults apply. The reset is recorded in the history when it changes any value.
- **Next run.** A saved policy applies to the next gate run.

The `get-policy-rules` tool also returns `policyLastChangedAt`: the time of the latest recorded change, or `null`. The policy itself is readable by any caller of that tool, because it explains why a release blocks. The change history is for Jira administrators only.

## Security notes

- **One verdict for everyone.** The gate always reads Jira and Confluence as the app (`api.asApp()`), from the panel and from MCP. The verdict does not depend on what one person can see, so a hidden issue cannot turn a BLOCK into a PASS. It also does not depend on a per-user grant for remote MCP clients.
- **The app can see more than the caller, so text is checked per caller.** Every caller gets the verdict, score, rule statuses, issue keys, severities and links. Links are permission-checked by Jira and Confluence when opened. An issue summary is returned only when that caller can browse that issue. The panel asks Jira as the viewer. The MCP action asks Jira about the caller's account, for up to 10 evidence issues. Issue security levels are respected by both. Confluence page titles are never returned. `evidenceRedacted: true` means something was withheld.
- **MCP callers must be identified.** The caller's account ID is taken only from the Forge invocation context, never from the request payload. A caller with no account ID, a caller without Browse Projects on the gated issue or project, and a caller whose permission lookup fails are all refused with `verdict: BLOCK`.
- **Fail closed.** An unreadable or oversized source is a BLOCK by default. Any error in an MCP call returns `verdict: BLOCK`. Error messages name the source and the HTTP status only.
- **Override permission.** In the Jira panel the viewer needs Edit Issues on the issue, checked as the viewer. Through MCP the bar is higher, because the agent being gated can reach that tool: the caller needs Administer Projects, and `allowMcpOverrides: false` turns the tool off. The override is always computed from the issue's own scope.
- **Overrides are scoped, audited and time-boxed.** Each override applies to one issue key, covers only the failures listed in it, and lasts 1 to `maxOverrideHours` hours. The audit comment is posted before the override is saved. If the comment fails, nothing is saved. If saving fails, the gate stays closed. Expired records stay in storage as the audit trail.
- **The approver is free text.** The code does not check that the named approver is the caller. The audit comment therefore also mentions the Jira user who recorded it. The stored record carries that account ID as `recordedBy`. A verdict returns `override.recordedBy` and `override.reason` only to a caller whose access to the gated issue was confirmed.
- **Input allow-listing.** Project keys, issue keys, service names and release tags are checked against patterns before they reach JQL or CQL. Values are also quoted. Issue types go into JQL by numeric ID. The panel takes its issue key from the Forge context, not from the browser.
- **No payloads in logs.** The app logs error names and HTTP status codes only. Response bodies are not logged or returned.
- **Scopes and why.**
  - `read:jira-work`, `write:jira-work`: search issues, read fields and issue types, check the viewer's access and permission (including the Administer Jira check on the admin page), and post the override audit comment.
  - `read:confluence-content.summary`, `search:confluence`: CQL search for runbook pages. The code reads page titles, dates and links.
  - `read:jira-user`: the caller permission checks on the MCP path (Browse Projects, Administer Projects).
  - `storage:app`: policy, policy change history and override records.

## Known limits

- The gate sees only what the app can see. An issue security level, Jira Service Management project permissions, or a Confluence space restriction that excludes the app hides those items from the gate.
- The MCP permission checks use Jira's "find users with permissions" lookup as the app. If the app cannot use it on a site, MCP calls are refused. The Jira panel does not depend on it.
- The `rovo:mcp` module is a Preview feature and may change.
- With `incidentProjectKeys` empty, the incident search covers every project the app can see.
- Issue keys, severities and the verdict are returned even for issues whose summary is withheld.
- Incident matching uses labels and components, not the "Affected services" field.
- The workflow validator has not run on a live site yet. Whether Jira refuses the transition and shows the message as described, and what Jira does if the validator function cannot be reached or times out at the platform level, are not documented. Treat enforcement as best effort until confirmed.
- On a transition shared by ordinary work, two or more open blockers hold each other back under the default policy (see "Enforce in a Jira workflow").

## Judges

Installation link: <paste link here>

**What you need.** A Jira Cloud site where you are an administrator, with Confluence on the same site. Jira Service Management, Rovo and Claude Code are optional.

**Install.**

1. Open the installation link above. Choose your site and install the app for Jira.
2. Open the installation link again. Choose the same site and install the app for Confluence.

Without the Confluence install, every release shows BLOCKED, because the runbook rule cannot read Confluence.

**Test it in five minutes, no script needed.**

1. Open an issue in a Jira software project. Pick one with no fix version, no component and no `service:` label, so the gate checks every open issue in the project and accepts any runbook page. Open the **ShipFence release gate** panel from the issue's Apps menu. Jira's wording can differ. The panel evaluates when it opens. On a clean site it shows BLOCKED. The runbook rule says "No rollback runbook found in Confluence." One line under the banner says what was checked.
2. In Confluence, create and publish a page with "runbook" in its title, for example "Rollback runbook". Confluence search can take about a minute to index a new page. Back on the Jira issue, click **Re-run gate**. The runbook rule passes.
3. If the site has no Jira Service Management incident issue type, the incident rule shows WARN ("Incidents were not checked"). To clear it, open Jira settings (the cog), then Apps, then **ShipFence policy**. Turn off **Check incidents** and click **Save policy**. The change appears under **Change history**, with who made it and when. Click **Re-run gate**. The banner shows CLEAR TO SHIP with a score of 100/100. On a site that has the incident issue type, skip this step. If the project has open issues with priority Highest or Blocker, the gate blocks on them. That is the gate working.
4. Block it. Open another issue in the same project that is not Done, and add the label `security-critical`. Go back to the first issue and click **Re-run gate**. The banner shows BLOCKED, score 60/100, 1 failing rule, with a link to the labelled issue.
5. Override it. The **Log audited override** form appears only while the gate is BLOCKED. Enter an approver name, a reason of 10 or more characters, and the hours the override lasts (up to 72 by default). Click **Record override**. You need the Edit Issues permission on the issue. The banner becomes CLEAR TO SHIP (OVERRIDDEN). The raw verdict stays BLOCK. An audit comment is posted on the issue. It lists exactly what the override covers.
6. Show that the override is scoped. Add the label `security-critical` to a third open issue, then click **Re-run gate** on the first issue. It shows BLOCKED again, because an override never covers a new failure.
7. Clear it. Move the labelled issues to Done, or remove the label. Click **Re-run gate**.

**Optional: Rovo chat.** Open Rovo chat and choose the ShipFence agent. Ask "Is this release clear to ship?" and give the issue key. It reports the same verdict. It cannot record an override.

**Optional: Claude Code through MCP.**

1. Turn on the three tools for external clients. See "Enable the MCP tools for external clients" above.
2. Connect Claude Code and install the skill. See "Connect Claude Code" above.
3. Run `/shipfence-check <ISSUE-KEY>` with the key of the issue you tested. While an uncovered `security-critical` issue is open in the project, it reports BLOCK and stops before any pull request. After step 7 it reports PASS.

Through MCP, recording an override needs the Administer Projects permission.

**Full demo data.** For the three seeded releases (BLOCK, WARN, PASS), see `DEMO_SCRIPT.md` and `scripts/seed_demo.sh`, which needs an Atlassian API token, `curl` and `jq`.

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

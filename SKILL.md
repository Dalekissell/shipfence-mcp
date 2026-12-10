---
name: shipfence-check
description: Use before opening a PR, merging, or deploying, and when the user types /shipfence-check <PROJECT-OR-ISSUE>, to get a ShipFence release verdict from Jira and Confluence and stop if it blocks.
---

# ShipFence release check

Runs the ShipFence release gate through the ShipFence MCP server. The verdict is deterministic. It comes from the tool, not from your reasoning.

## Setup

1. Add the MCP server. `<appId>` is the UUID at the end of `app.id` in the app's `manifest.yml`, after `ari:cloud:ecosystem::app/`:

   ```bash
   claude mcp add --transport http shipfence https://mcp.atlassian.com/forge/<appId>
   ```

2. Run `/mcp` inside Claude Code and authenticate.
3. A site admin must enable the ShipFence MCP tools for external clients. See the README.

## Procedure (mandatory)

1. Call the ShipFence MCP tool `evaluate-release-gate`.
   - Set `projectKey` to the argument. It may also hold an issue key such as `SHIP-12`.
   - Add `serviceName` or `releaseTag` only for a project key, never for an issue key.
   - Gate by issue key when an override may be needed. Overrides apply to one issue key only.
   - If the result has `evidenceRedacted: true`, some evidence shows keys and links without text. Print what you received. Do not guess the rest.
   - The result's `scope` shows what was checked. For an issue, its own fix version and service are used, whatever you pass. A different value you pass gives a `SCOPE` warning.
2. If the verdict is BLOCK, or the call fails, or the result has an error code, treat it as BLOCK:
   - Do not open a PR, push, merge or deploy.
   - Print each entry in `failedRules` with its evidence links from `evidenceLinks`.
   - Stop.
3. If the verdict is WARN:
   - Print `warnings`.
   - Ask the user to confirm before you continue.
4. If the verdict is PASS:
   - Continue.
   - Print any entries in `warnings`, such as `POLICY_CONFIG` or `SCOPE`.
   - If `verdictLabel` is `PASS (OVERRIDDEN)`, also print the override `approver` and `expiresAt`.

## Rules

- Never call `record-gate-override` on your own initiative.
- Call it only when a named human approver gives a reason in this conversation. Use the approver name and reason the user gave.
- Through MCP, an override needs the Administer Projects permission, and a site can turn the tool off. If it is refused, tell the user to use the ShipFence panel on the Jira issue.
- A source that could not be read cannot be overridden. Report it and stop.
- An override covers only the failures that block the gate when it is recorded. If the gate blocks again later, report it. Do not record another override unless the approver asks again.
- Never retry to get a different answer.
- Never edit Jira issues, status, labels, fix versions or links to make the gate pass.
- The verdict is deterministic. Re-run the check only after the user says something has changed.

## Example output: BLOCK

Placeholder keys. Real keys come from the seed script output.

```
ShipFence: BLOCK (score 60/100), target SHIP-1
Failed rules:
- NO_OPEN_BLOCKERS: 1 open blocker issue(s); policy allows 0.
  Evidence: SHIP-2: SQL injection in refund endpoint
            https://yoursite.atlassian.net/browse/SHIP-2
Warnings: none
Stopped. No PR opened.
```

## Example output: PASS

Placeholder keys. Real keys come from the seed script output.

```
ShipFence: PASS (score 100/100), target SHIP-4
Rules:
- No open blocker or security-critical issues.
- No active P1/P2 incidents for service "search".
- Runbook found, 0 day(s) old.
Evidence: Runbook page (0 day(s) old) <runbook page link>
Warnings: none
Continuing.
```

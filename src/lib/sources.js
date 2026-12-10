// Atlassian product lookups. Each returns { ok, items, error } and never throws, so a
// failing source becomes an explicit "could not verify" rule result (fail closed).
//
// `requester` is api.asApp() for MCP actions (remote MCP clients have no user consent
// entry) or api.asUser() for the Jira panel (respects the viewer's permissions).

import { route } from '@forge/api';
import { blockerJql, incidentJql, runbookCql } from '../policy/inputs.js';

const MAX_RESULTS = 100;
const ISSUE_FIELDS = ['summary', 'priority', 'labels', 'status', 'components'];

async function readJson(res, what) {
  if (!res.ok) {
    // Status only: response bodies can echo issue data and are not logged.
    throw new Error(`${what} returned HTTP ${res.status}`);
  }
  return res.json();
}

export async function jiraBaseUrl(requester) {
  try {
    const info = await readJson(await requester.requestJira(route`/rest/api/3/serverInfo`), 'Jira serverInfo');
    return String(info.baseUrl || '').replace(/\/$/, '');
  } catch {
    return '';
  }
}

async function searchIssues(requester, jql) {
  const res = await requester.requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ jql, fields: ISSUE_FIELDS, maxResults: MAX_RESULTS }),
  });
  const data = await readJson(res, 'Jira search');
  return { issues: data.issues || [], truncated: data.isLast === false };
}

function toIssue(raw, baseUrl) {
  const f = raw.fields || {};
  return {
    key: raw.key,
    summary: f.summary || '',
    priority: f.priority?.name || null,
    labels: f.labels || [],
    components: (f.components || []).map((c) => c.name),
    statusCategory: f.status?.statusCategory?.key || null,
    url: baseUrl ? `${baseUrl}/browse/${raw.key}` : null,
  };
}

export async function fetchBlockers(requester, scope, baseUrl) {
  try {
    const { issues, truncated } = await searchIssues(requester, blockerJql(scope));
    return { ok: true, items: issues.map((i) => toIssue(i, baseUrl)), truncated };
  } catch (e) {
    return { ok: false, items: [], error: e.message };
  }
}

export async function fetchIncidents(requester, policy, baseUrl) {
  try {
    const { issues, truncated } = await searchIssues(requester, incidentJql(policy));
    const items = issues.map((raw) => {
      const i = toIssue(raw, baseUrl);
      return { ...i, services: [...i.labels, ...i.components] };
    });
    return { ok: true, items, truncated };
  } catch (e) {
    // Sites without JSM have no Incident issue type: JQL returns 400. Surface it plainly.
    const hint = / 400$/.test(e.message) ? '; is Jira Service Management installed with an Incident issue type?' : '';
    return { ok: false, items: [], error: `${e.message}${hint}` };
  }
}

export async function fetchRunbooks(requester, scope) {
  try {
    const cql = runbookCql(scope);
    const res = await requester.requestConfluence(route`/wiki/rest/api/search?cql=${cql}&limit=10`, {
      headers: { Accept: 'application/json' },
    });
    const data = await readJson(res, 'Confluence search');
    const base = String(data._links?.base || '').replace(/\/$/, '');
    const items = (data.results || [])
      .filter((r) => r.content && r.content.type === 'page')
      .map((r) => ({
        id: r.content.id,
        title: r.content.title || r.title || 'Untitled',
        lastUpdated: r.lastModified || r.content.version?.when || null,
        url: base && r.content._links?.webui ? `${base}${r.content._links.webui}` : null,
      }));
    return { ok: true, items };
  } catch (e) {
    return { ok: false, items: [], error: e.message };
  }
}

/** Post an Atlassian Document Format comment on an issue. Throws on failure. */
export async function postIssueComment(requester, issueKey, adf) {
  const res = await requester.requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: adf }),
  });
  return readJson(res, 'Jira add comment');
}

/**
 * Release tag and service for an issue: first fix version; first `service:<name>` label,
 * else the first component. Missing values stay null.
 */
export async function issueContext(requester, issueKey) {
  const res = await requester.requestJira(route`/rest/api/3/issue/${issueKey}?fields=labels,components,fixVersions`, {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) return { serviceName: null, releaseTag: null };
  const f = (await res.json()).fields || {};
  const label = (f.labels || []).find((l) => /^service:/i.test(l));
  return {
    serviceName: label ? label.slice('service:'.length) : f.components?.[0]?.name || null,
    releaseTag: f.fixVersions?.[0]?.name || null,
  };
}

/** True if the issue exists and is visible to the requester. */
export async function issueExists(requester, issueKey) {
  const res = await requester.requestJira(route`/rest/api/3/issue/${issueKey}?fields=summary`, {
    headers: { Accept: 'application/json' },
  });
  return res.ok;
}

/** Does this Atlassian account have EDIT_ISSUES on the issue? Checked as the app. */
export async function userCanEditIssue(requester, accountId, issueKey) {
  const res = await requester.requestJira(
    route`/rest/api/3/user/permission/search?permissions=EDIT_ISSUES&issueKey=${issueKey}&accountId=${accountId}&maxResults=1`,
    { headers: { Accept: 'application/json' } },
  );
  if (!res.ok) throw new Error(`Jira permission check returned HTTP ${res.status}`);
  const users = await res.json();
  return Array.isArray(users) && users.some((u) => u.accountId === accountId);
}

// Atlassian product lookups. Each fetch* returns { ok, items, error } and never throws, so
// a failing source becomes an explicit "could not verify" rule result (fail closed).
//
// `requester` is api.asApp() for MCP actions (remote MCP clients have no user consent
// entry) or api.asUser() for the Jira panel (respects the viewer's permissions).

import { route } from '@forge/api';
import { blockerJql, incidentJql, runbookCql } from '../policy/inputs.js';

const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const ISSUE_FIELDS = ['summary', 'priority', 'labels', 'status', 'components'];
const JSON_HEADERS = { Accept: 'application/json', 'Content-Type': 'application/json' };

async function readJson(res, what) {
  // Status only: response bodies can echo issue data and are never logged or returned.
  if (!res.ok) throw new Error(`${what} returned HTTP ${res.status}`);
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

/**
 * Every match for a JQL query. Throws when the result is larger than the cap: a partial
 * read could hide a blocker, so the caller treats it as "could not verify".
 */
async function searchAll(requester, jql) {
  const issues = [];
  let nextPageToken;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const body = { jql, fields: ISSUE_FIELDS, maxResults: PAGE_SIZE, ...(nextPageToken ? { nextPageToken } : {}) };
    const res = await requester.requestJira(route`/rest/api/3/search/jql`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(body),
    });
    const data = await readJson(res, 'Jira search');
    issues.push(...(data.issues || []));
    nextPageToken = data.nextPageToken;
    if (!nextPageToken || data.isLast === true) return issues;
  }
  throw new Error(`Jira search matched more than ${PAGE_SIZE * MAX_PAGES} issues; narrow the scope`);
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
    const issues = await searchAll(requester, blockerJql(scope));
    return { ok: true, items: issues.map((i) => toIssue(i, baseUrl)) };
  } catch (e) {
    return { ok: false, items: [], error: e.message };
  }
}

/**
 * Open incidents. Incident issue types are looked up by name (policy.incidentIssueTypes)
 * and searched by id. A site with no such type has no incidents to check: that is reported
 * as an empty, successful read with a note, not as a failure.
 */
export async function fetchIncidents(requester, policy, baseUrl) {
  try {
    const types = await readJson(
      await requester.requestJira(route`/rest/api/3/issuetype`, { headers: { Accept: 'application/json' } }),
      'Jira issue types',
    );
    const wanted = policy.incidentIssueTypes.map((n) => n.trim().toLowerCase());
    const issueTypeIds = [...new Set((types || []).filter((t) => wanted.includes(String(t.name).trim().toLowerCase())).map((t) => String(t.id)))];
    if (issueTypeIds.length === 0) {
      return { ok: true, items: [], note: 'No incident issue type exists on this site, so there were no incidents to check.' };
    }
    const issues = await searchAll(requester, incidentJql({ incidentProjectKeys: policy.incidentProjectKeys, issueTypeIds }));
    const items = issues.map((raw) => {
      const i = toIssue(raw, baseUrl);
      return { ...i, services: [...i.labels, ...i.components] };
    });
    return { ok: true, items };
  } catch (e) {
    return { ok: false, items: [], error: e.message };
  }
}

export async function fetchRunbooks(requester, scope) {
  try {
    const cql = runbookCql(scope);
    // Sorted newest first, so the first page always holds the freshest runbook.
    const res = await requester.requestConfluence(route`/wiki/rest/api/search?cql=${cql}&limit=10`, {
      headers: { Accept: 'application/json' },
    });
    const data = await readJson(res, 'Confluence search');
    const base = String(data._links?.base || '').replace(/\/$/, '');
    const items = (data.results || [])
      .filter((r) => r.content && r.content.type === 'page')
      .map((r) => ({
        id: String(r.content.id),
        title: r.content.title || r.title || 'Untitled',
        lastUpdated: r.lastModified || r.content.version?.when || null,
        url: base && r.content._links?.webui ? `${base}${r.content._links.webui}` : null,
      }));
    return { ok: true, items };
  } catch (e) {
    return { ok: false, items: [], error: e.message };
  }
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

/** Post an Atlassian Document Format comment on an issue. Throws on failure. */
export async function postIssueComment(requester, issueKey, adf) {
  const res = await requester.requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ body: adf }),
  });
  return readJson(res, 'Jira add comment');
}

/**
 * Does this Atlassian account hold a permission? Asked as the app (MCP path). Pass exactly
 * one of issueKey or projectKey. Throws if Jira cannot answer.
 */
export async function accountHasPermission(requester, accountId, permission, { issueKey, projectKey }) {
  const res = issueKey
    ? await requester.requestJira(
        route`/rest/api/3/user/permission/search?permissions=${permission}&issueKey=${issueKey}&accountId=${accountId}&maxResults=1`,
        { headers: { Accept: 'application/json' } },
      )
    : await requester.requestJira(
        route`/rest/api/3/user/permission/search?permissions=${permission}&projectKey=${projectKey}&accountId=${accountId}&maxResults=1`,
        { headers: { Accept: 'application/json' } },
      );
  const users = await readJson(res, 'Jira permission check');
  return Array.isArray(users) && users.some((u) => u.accountId === accountId);
}

/** Does the current user hold a permission on the issue? Asked as the user (panel path). */
export async function viewerHasPermission(requester, permission, issueKey) {
  const res = await requester.requestJira(route`/rest/api/3/mypermissions?issueKey=${issueKey}&permissions=${permission}`, {
    headers: { Accept: 'application/json' },
  });
  const data = await readJson(res, 'Jira permission check');
  return data.permissions?.[permission]?.havePermission === true;
}

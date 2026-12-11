// Atlassian product lookups. Each fetch* returns { ok, items, error } and never throws, so
// a failing source becomes an explicit "could not verify" rule result (fail closed).
//
// `requester` is api.asApp() for everything the verdict is built from, and api.asUser()
// only for the checks made on behalf of the person looking at a Jira page.

import { route } from '@forge/api';
import { blockerJql, incidentJql, runbookCql } from '../policy/inputs.js';

const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const ISSUE_FIELDS = ['summary', 'priority', 'labels', 'status', 'components', 'fixVersions'];
const JSON_HEADERS = { Accept: 'application/json', 'Content-Type': 'application/json' };

// An error whose message is written here and is safe to show a caller. Anything else that
// is thrown (network or platform errors) may carry internals, so it is reported generically.
class SourceError extends Error {}
const safeMessage = (e) => (e instanceof SourceError ? e.message : 'request failed');

async function readJson(res, what) {
  // Status only: response bodies can echo issue data and are never logged or returned.
  if (!res.ok) throw new SourceError(`${what} returned HTTP ${res.status}`);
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
    // A reply without an issue list is not "zero issues": treat it as unreadable.
    if (!Array.isArray(data.issues)) throw new SourceError('Jira search returned an unexpected reply');
    issues.push(...data.issues);
    nextPageToken = data.nextPageToken;
    if (!nextPageToken || data.isLast === true) return issues;
  }
  throw new SourceError(`Jira search matched more than ${PAGE_SIZE * MAX_PAGES} issues; narrow the scope`);
}

function toIssue(raw, baseUrl) {
  const f = raw.fields || {};
  return {
    key: raw.key,
    summary: f.summary || '',
    priority: f.priority?.name || null,
    labels: f.labels || [],
    components: (f.components || []).map((c) => c.name),
    fixVersions: (f.fixVersions || []).map((v) => v?.name).filter((n) => typeof n === 'string'),
    statusCategory: f.status?.statusCategory?.key || null,
    url: baseUrl ? `${baseUrl}/browse/${raw.key}` : null,
  };
}

export async function fetchBlockers(requester, scope, baseUrl) {
  try {
    const issues = await searchAll(requester, blockerJql(scope));
    return { ok: true, items: issues.map((i) => toIssue(i, baseUrl)) };
  } catch (e) {
    return { ok: false, items: [], error: safeMessage(e) };
  }
}

/**
 * Open incidents. Incident issue types are looked up by name (policy.incidentIssueTypes)
 * and searched by id. A site with no such type has no incidents to check: that is reported
 * as `notApplicable`, which the engine states in the rule result.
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
      // Incident projects are configured, so incidents are expected here: not finding the
      // issue type means the app cannot see it. That is a failed read, not "nothing to check".
      if (policy.incidentProjectKeys.length > 0) {
        throw new SourceError('no incident issue type is visible to the app, but incident projects are configured');
      }
      return { ok: true, items: [], notApplicable: true };
    }
    const issues = await searchAll(requester, incidentJql({ incidentProjectKeys: policy.incidentProjectKeys, issueTypeIds }));
    const items = issues.map((raw) => {
      const i = toIssue(raw, baseUrl);
      return { ...i, services: [...i.labels, ...i.components] };
    });
    return { ok: true, items };
  } catch (e) {
    return { ok: false, items: [], error: safeMessage(e) };
  }
}

/**
 * A link to a Confluence page built from its id alone. The link Confluence itself offers
 * carries the page title in its path, and page titles are never shown to a caller who may
 * not be able to open the page. A page whose id is not a number gets no link, and neither
 * does a site address that is not https.
 */
export function pageUrl(base, id) {
  const pageId = String(id ?? '');
  return /^https:\/\//.test(String(base ?? '')) && /^[0-9]+$/.test(pageId) ? `${base}/pages/viewpage.action?pageId=${pageId}` : null;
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
        url: pageUrl(base, r.content.id),
      }));
    return { ok: true, items };
  } catch (e) {
    return { ok: false, items: [], error: safeMessage(e) };
  }
}

/**
 * The names of the project's fix versions, as Jira lists them. `{ ok, names }` and never
 * throws: when Jira cannot answer, `ok` is false and the caller must not treat that as
 * "the version exists".
 */
export async function fetchVersionNames(requester, projectKey) {
  try {
    const res = await requester.requestJira(route`/rest/api/3/project/${projectKey}/versions`, { headers: { Accept: 'application/json' } });
    const data = await readJson(res, 'Jira project versions');
    if (!Array.isArray(data)) throw new SourceError('Jira project versions returned an unexpected reply');
    return { ok: true, names: data.map((v) => v?.name).filter((n) => typeof n === 'string') };
  } catch (e) {
    return { ok: false, names: [], error: safeMessage(e) };
  }
}

/**
 * Release tag and service for an issue: first fix version; first `service:<name>` label,
 * else the first component. Missing values stay null. Throws if the issue cannot be read.
 * Only the first fix version is used.
 */
export async function issueContext(requester, issueKey) {
  const res = await requester.requestJira(route`/rest/api/3/issue/${issueKey}?fields=labels,components,fixVersions`, {
    headers: { Accept: 'application/json' },
  });
  // Not found or unreadable must stop the gate: carrying on without the issue's own release
  // and service would silently change what is checked.
  const f = (await readJson(res, 'Jira issue read')).fields || {};
  const label = (f.labels || []).find((l) => /^service:/i.test(l));
  const version = f.fixVersions?.[0];
  return {
    serviceName: label ? label.slice('service:'.length) : f.components?.[0]?.name || null,
    // A fix version whose name is missing is still a fix version: '' and not null, so the
    // release scope rule cannot take it for "no release".
    releaseTag: version ? (typeof version.name === 'string' ? version.name : '') : null,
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

/**
 * Which of these issue keys can the current user see? Asked as the user (panel path), so
 * project permissions and issue security levels both apply. Returns a Set; empty on error.
 */
export async function viewerVisibleKeys(requester, keys) {
  const wanted = [...new Set(keys)].slice(0, 100);
  if (wanted.length === 0) return new Set();
  try {
    const res = await requester.requestJira(route`/rest/api/3/issue/bulkfetch`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ issueIdsOrKeys: wanted, fields: ['summary'] }),
    });
    const data = await readJson(res, 'Jira bulk fetch');
    return new Set((data.issues || []).map((i) => String(i.key)).filter((k) => wanted.includes(k)));
  } catch {
    return new Set();
  }
}

/**
 * Can the current user see this one issue? Asked as the user. Unlike viewerVisibleKeys this
 * throws when Jira cannot answer, so a caller can tell "not visible" from "could not ask".
 */
export async function viewerSeesIssue(requester, issueKey) {
  const res = await requester.requestJira(route`/rest/api/3/issue/bulkfetch`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ issueIdsOrKeys: [issueKey], fields: ['summary'] }),
  });
  const data = await readJson(res, 'Jira bulk fetch');
  if (!Array.isArray(data.issues)) throw new SourceError('Jira bulk fetch returned an unexpected reply');
  return data.issues.some((i) => String(i.key) === issueKey);
}

/** Does the current user hold a permission on the issue? Asked as the user (panel path). */
export async function viewerHasPermission(requester, permission, issueKey) {
  const res = await requester.requestJira(route`/rest/api/3/mypermissions?issueKey=${issueKey}&permissions=${permission}`, {
    headers: { Accept: 'application/json' },
  });
  const data = await readJson(res, 'Jira permission check');
  return data.permissions?.[permission]?.havePermission === true;
}

/** Is the current user a Jira administrator? Asked as the user. Throws if Jira cannot answer. */
export async function viewerIsJiraAdmin(requester) {
  const res = await requester.requestJira(route`/rest/api/3/mypermissions?permissions=ADMINISTER`, {
    headers: { Accept: 'application/json' },
  });
  const data = await readJson(res, 'Jira permission check');
  return data.permissions?.ADMINISTER?.havePermission === true;
}

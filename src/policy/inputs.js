// Input validation and query building for the gate. Pure: no Forge imports.
// Every value that reaches JQL or CQL passes through here first.

const PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,9}$/;
export const ISSUE_KEY = /^([A-Z][A-Z0-9_]{1,9})-[1-9][0-9]{0,8}$/;
const SERVICE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const RELEASE_TAG = /^[A-Za-z0-9][A-Za-z0-9 ._+\-/]{0,63}$/;
const VERSION_ID = /^[1-9][0-9]{0,17}$/;

export const isProjectKey = (v) => typeof v === 'string' && PROJECT_KEY.test(v);
/** A Jira version id as it may go into a query: digits only, as text or as a whole number. */
export const isVersionId = (v) => (typeof v === 'string' || Number.isSafeInteger(v)) && VERSION_ID.test(String(v));

export class InputError extends Error {
  constructor(message) {
    super(message);
    this.code = 'INVALID_INPUT';
  }
}

const clean = (v) => (typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim());

/**
 * Normalise gate inputs from the MCP client or the panel.
 * Accepts a project key or issue key in `projectKey` too, so `/shipfence-check SHIP-12` works.
 */
export function parseGateInput(raw = {}) {
  let projectKey = clean(raw.projectKey).toUpperCase();
  let issueKey = clean(raw.issueKey).toUpperCase();
  const releaseTag = clean(raw.releaseTag);
  const serviceName = clean(raw.serviceName);

  if (!issueKey && ISSUE_KEY.test(projectKey)) {
    issueKey = projectKey;
    projectKey = '';
  }
  if (issueKey) {
    const m = ISSUE_KEY.exec(issueKey);
    if (!m) throw new InputError(`issueKey "${issueKey}" is not a valid Jira issue key.`);
    if (projectKey && projectKey !== m[1]) {
      throw new InputError(`issueKey ${issueKey} does not belong to project ${projectKey}.`);
    }
    projectKey = m[1];
  }
  if (!projectKey) throw new InputError('projectKey or issueKey is required.');
  if (!PROJECT_KEY.test(projectKey)) throw new InputError(`projectKey "${projectKey}" is not a valid Jira project key.`);
  if (releaseTag && !RELEASE_TAG.test(releaseTag)) throw new InputError('releaseTag has unsupported characters.');
  if (serviceName && !SERVICE.test(serviceName)) throw new InputError('serviceName has unsupported characters.');

  return {
    projectKey,
    issueKey: issueKey || null,
    releaseTag: releaseTag || null,
    serviceName: serviceName || null,
  };
}

/** Override target for a gate scope: the issue key, else project + release tag, else project. */
export function gateTarget({ projectKey, issueKey, releaseTag }) {
  if (issueKey) return issueKey;
  if (releaseTag) return `release:${projectKey}:${releaseTag}`;
  return `project:${projectKey}`;
}

/** Quote a value for JQL/CQL string literals. Inputs are already allow-listed; this is defence in depth. */
export function quote(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Open issues in scope. Blocker filtering happens in the engine, from policy.
 *
 * `versionId` narrows by a fix version's numeric id, as the release board does. It is used
 * instead of `releaseTag`, so a version name never has to be put in the query.
 */
export function blockerJql({ projectKey, issueKey, releaseTag, versionId }) {
  let scope = `project = ${quote(projectKey)}`;
  if (versionId !== undefined && versionId !== null) {
    if (!isVersionId(versionId)) throw new InputError('versionId is not a numeric Jira version id.');
    scope += ` AND fixVersion = ${String(versionId)}`;
  } else if (releaseTag) scope += ` AND fixVersion = ${quote(releaseTag)}`;
  // Issues linked to the gated issue count whatever their project or fix version.
  if (issueKey) scope = `((${scope}) OR issue in linkedIssues(${quote(issueKey)}))`;
  return `${scope} AND statusCategory != Done ORDER BY priority DESC, key ASC`;
}

/** Open incidents. Issue types go in by numeric id: a missing type name would be a JQL error. */
export function incidentJql({ incidentProjectKeys = [], issueTypeIds = [] } = {}) {
  const ids = issueTypeIds.map(String).filter((id) => /^[0-9]+$/.test(id));
  if (ids.length === 0) throw new InputError('incidentJql needs at least one issue type id.');
  const parts = [`issuetype in (${ids.join(', ')})`, 'statusCategory != Done'];
  const keys = incidentProjectKeys.filter((k) => PROJECT_KEY.test(k));
  if (keys.length) parts.unshift(`project in (${keys.map(quote).join(', ')})`);
  return `${parts.join(' AND ')} ORDER BY priority DESC, key ASC`;
}

/** The setup check's Jira search: any open issue, one result asked for. It has a restriction, as Jira's search requires. */
export const PROBE_JQL = 'statusCategory != Done ORDER BY key ASC';

export function runbookCql({ serviceName }) {
  const kind = '(label = "runbook" OR label = "rollback" OR title ~ "runbook" OR title ~ "rollback")';
  const svc = serviceName ? ` AND (title ~ ${quote(serviceName)} OR label = ${quote(serviceName.toLowerCase().replace(/\s+/g, '-'))})` : '';
  return `type = page AND ${kind}${svc} ORDER BY lastmodified DESC`;
}

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { parseGateInput, gateTarget, quote, blockerJql, incidentJql, runbookCql } from '../src/policy/inputs.js';

describe('parseGateInput', () => {
  test('project key only', () => {
    assert.deepEqual(parseGateInput({ projectKey: 'ship' }), { projectKey: 'SHIP', issueKey: null, releaseTag: null, serviceName: null });
  });
  test('issue key passed as projectKey is recognised', () => {
    const r = parseGateInput({ projectKey: 'SHIP-42' });
    assert.equal(r.issueKey, 'SHIP-42');
    assert.equal(r.projectKey, 'SHIP');
  });
  test('issue key derives project', () => {
    assert.equal(parseGateInput({ issueKey: 'ops-7' }).projectKey, 'OPS');
  });
  test('mismatched project and issue rejected', () => {
    assert.throws(() => parseGateInput({ projectKey: 'ABC', issueKey: 'XYZ-1' }), /does not belong/);
  });
  test('missing scope rejected', () => {
    assert.throws(() => parseGateInput({}), /required/);
  });
  test('JQL injection attempts rejected', () => {
    assert.throws(() => parseGateInput({ projectKey: 'SHIP" OR 1=1' }), /valid/);
    assert.throws(() => parseGateInput({ projectKey: 'SHIP', releaseTag: 'v1" OR project = X' }), /releaseTag/);
    assert.throws(() => parseGateInput({ projectKey: 'SHIP', serviceName: 'pay"ments' }), /serviceName/);
  });
  test('accepts typical release tags and service names', () => {
    const r = parseGateInput({ projectKey: 'SHIP', releaseTag: 'v2.4.0-rc.1', serviceName: 'payments-api' });
    assert.equal(r.releaseTag, 'v2.4.0-rc.1');
    assert.equal(r.serviceName, 'payments-api');
  });
});

describe('gateTarget', () => {
  test('issue wins, then release, then project', () => {
    assert.equal(gateTarget({ projectKey: 'S', issueKey: 'S-1', releaseTag: 'v1' }), 'S-1');
    assert.equal(gateTarget({ projectKey: 'S', releaseTag: 'v1' }), 'release:S:v1');
    assert.equal(gateTarget({ projectKey: 'S' }), 'project:S');
  });
});

describe('query builders', () => {
  test('quote escapes quotes and backslashes', () => {
    assert.equal(quote('a"b\\c'), '"a\\"b\\\\c"');
  });
  test('blocker JQL scopes by project, release and linked issues', () => {
    assert.equal(blockerJql({ projectKey: 'SHIP' }), 'project = "SHIP" AND statusCategory != Done ORDER BY priority DESC, key ASC');
    assert.match(blockerJql({ projectKey: 'SHIP', releaseTag: 'v2' }), /fixVersion = "v2"/);
    assert.match(blockerJql({ projectKey: 'SHIP', issueKey: 'SHIP-1' }), /linkedIssues\("SHIP-1"\)/);
  });
  test('incident JQL filters to valid project keys only', () => {
    assert.equal(incidentJql({ incidentProjectKeys: ['OPS', 'bad key'] }), 'project in ("OPS") AND issuetype = Incident AND statusCategory != Done ORDER BY priority DESC, key ASC');
    assert.doesNotMatch(incidentJql(), /project in/);
  });
  test('runbook CQL includes the service when given', () => {
    assert.match(runbookCql({ serviceName: 'Payments API' }), /title ~ "Payments API" OR label = "payments-api"/);
    assert.doesNotMatch(runbookCql({}), /AND \(title ~ "/);
  });
});

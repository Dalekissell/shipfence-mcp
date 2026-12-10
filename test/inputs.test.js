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
  test('each dangerous character is rejected on its own', () => {
    for (const ch of ['"', '\\', '`', '\n', "'", '(', ')', ';']) {
      assert.throws(() => parseGateInput({ projectKey: 'SHIP', releaseTag: `v1${ch}x` }), /releaseTag/, `releaseTag ${JSON.stringify(ch)}`);
      assert.throws(() => parseGateInput({ projectKey: 'SHIP', serviceName: `pay${ch}x` }), /serviceName/, `serviceName ${JSON.stringify(ch)}`);
    }
  });
  test('length caps: 64 characters accepted, 65 rejected', () => {
    assert.equal(parseGateInput({ projectKey: 'SHIP', releaseTag: 'v'.repeat(64) }).releaseTag.length, 64);
    assert.throws(() => parseGateInput({ projectKey: 'SHIP', releaseTag: 'v'.repeat(65) }), /releaseTag/);
    assert.equal(parseGateInput({ projectKey: 'SHIP', serviceName: 's'.repeat(64) }).serviceName.length, 64);
    assert.throws(() => parseGateInput({ projectKey: 'SHIP', serviceName: 's'.repeat(65) }), /serviceName/);
  });
  test('issue number 0 and malformed issue keys are rejected', () => {
    assert.throws(() => parseGateInput({ issueKey: 'SHIP-0' }), /valid/);
    assert.throws(() => parseGateInput({ issueKey: 'SHIP' }), /valid/);
    assert.throws(() => parseGateInput({ issueKey: 'SHIP-1 OR 1=1' }), /valid/);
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
  test('blocker JQL scopes by project and release', () => {
    assert.equal(blockerJql({ projectKey: 'SHIP' }), 'project = "SHIP" AND statusCategory != Done ORDER BY priority DESC, key ASC');
    assert.equal(
      blockerJql({ projectKey: 'SHIP', releaseTag: 'v2' }),
      'project = "SHIP" AND fixVersion = "v2" AND statusCategory != Done ORDER BY priority DESC, key ASC',
    );
  });
  test('linked issues count whatever their project or fix version', () => {
    assert.equal(
      blockerJql({ projectKey: 'SHIP', issueKey: 'SHIP-1', releaseTag: 'v2' }),
      '((project = "SHIP" AND fixVersion = "v2") OR issue in linkedIssues("SHIP-1")) AND statusCategory != Done ORDER BY priority DESC, key ASC',
    );
  });
  test('incident JQL uses numeric type ids and valid project keys only', () => {
    assert.equal(
      incidentJql({ incidentProjectKeys: ['OPS', 'bad key'], issueTypeIds: ['10005', 10006, '1 OR 1=1'] }),
      'project in ("OPS") AND issuetype in (10005, 10006) AND statusCategory != Done ORDER BY priority DESC, key ASC',
    );
    assert.doesNotMatch(incidentJql({ issueTypeIds: ['1'] }), /project in/);
    assert.throws(() => incidentJql({ issueTypeIds: ['abc'] }), /issue type id/);
  });
  test('runbook CQL includes the service when given', () => {
    assert.match(runbookCql({ serviceName: 'Payments API' }), /title ~ "Payments API" OR label = "payments-api"/);
    assert.doesNotMatch(runbookCql({}), /AND \(title ~ "/);
  });
});

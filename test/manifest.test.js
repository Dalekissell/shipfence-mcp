// Pins the manifest's shape: scopes, which tools and agent actions exist, and that every
// handler it names is exported. Each new module extends these lists on purpose.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const cliRequire = createRequire(createRequire(import.meta.url).resolve('@forge/cli/package.json'));
const manifest = cliRequire('yaml').parse(readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8'));
const { modules } = manifest;
const actions = new Map(modules.action.map((a) => [a.key, a]));
const functions = new Map(modules.function.map((f) => [f.key, f]));

describe('manifest shape', () => {
  test('scopes are exactly the six the code uses', () => {
    assert.deepEqual([...manifest.permissions.scopes].sort(), ['read:confluence-content.summary', 'read:jira-user', 'read:jira-work', 'search:confluence', 'storage:app', 'write:jira-work']);
  });

  test('every MCP tool and agent action names an action that exists', () => {
    const named = [...modules['rovo:mcp'].flatMap((m) => m.tools), ...modules['rovo:agent'].flatMap((a) => a.actions)];
    assert.ok(named.length > 0);
    for (const key of named) assert.ok(actions.has(key), key);
  });

  test('every action, resolver and validator names a function, and every function handler is exported', () => {
    const refs = [
      ...modules.action.map((a) => a.function),
      modules['jira:issuePanel'][0].resolver.function,
      modules['jira:adminPage'][0].resolver.function,
      ...modules['jira:workflowValidator'].map((v) => v.function),
    ];
    for (const key of refs) assert.ok(functions.has(key), key);
    for (const f of modules.function) {
      const [mod, name] = f.handler.split('.');
      const src = readFileSync(new URL(`../src/${mod}.js`, import.meta.url), 'utf8');
      assert.match(src, new RegExp(`export (async function|const) ${name}\\b`), f.handler);
    }
  });

  test('only record-gate-override can write; every other action is read-only', () => {
    for (const a of modules.action) {
      assert.equal(a.actionVerb, a.key === 'record-gate-override' ? 'CREATE' : 'GET', a.key);
    }
  });

  test('the Rovo agent cannot record an override', () => {
    for (const agent of modules['rovo:agent']) assert.ok(!agent.actions.includes('record-gate-override'));
  });

  test('the workflow validator is function-based, for both project types, with no expression', () => {
    assert.equal(modules['jira:workflowValidator'].length, 1);
    const v = modules['jira:workflowValidator'][0];
    assert.equal(functions.get(v.function).handler, 'workflow/validator.validate');
    assert.equal(v.expression, undefined);
    assert.deepEqual(v.projectTypes, ['company-managed', 'team-managed']);
  });

  test('action descriptions stay within the 255 characters the manifest schema allows', () => {
    for (const a of modules.action) assert.ok(a.description.length <= 255, `${a.key}: ${a.description.length}`);
  });

  test('resources stay within the platform limit of 10', () => {
    assert.ok(manifest.resources.length <= 10);
  });
});

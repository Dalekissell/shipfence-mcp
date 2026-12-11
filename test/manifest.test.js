// Pins the manifest's shape: scopes, which tools and agent actions exist, and that every
// handler it names is exported. Each new module extends these lists on purpose.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';

const cliRequire = createRequire(createRequire(import.meta.url).resolve('@forge/cli/package.json'));
const manifest = cliRequire('yaml').parse(readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8'));
const { modules } = manifest;
const actions = new Map(modules.action.map((a) => [a.key, a]));
const functions = new Map(modules.function.map((f) => [f.key, f]));
const everyModule = Object.values(modules).flat();
const ICON = 'resource:brand-assets;janus.svg';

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
      modules['jira:projectPage'][0].resolver.function,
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

  test('the release board is one native project page with its own resource and resolver, and the app icon', () => {
    assert.equal(modules['jira:projectPage'].length, 1);
    const page = modules['jira:projectPage'][0];
    assert.deepEqual(page, { key: 'janus-board', title: 'Release gates', icon: ICON, resource: 'board-ui', render: 'native', resolver: { function: 'board-resolver' } });
    assert.equal(functions.get('board-resolver').handler, 'resolvers/board.handler');
    // Each screen has its own resolver function: the board cannot reach the panel's or the admin's definitions.
    const resolvers = [modules['jira:issuePanel'][0], modules['jira:adminPage'][0], page].map((m) => m.resolver.function);
    assert.equal(new Set(resolvers).size, 3);
  });

  test('every screen is native UI Kit and names a resource that exists', () => {
    const resources = new Map(manifest.resources.map((r) => [r.key, r.path]));
    for (const screen of [modules['jira:issuePanel'][0], modules['jira:adminPage'][0], modules['jira:projectPage'][0]]) {
      assert.equal(screen.render, 'native', screen.key);
      assert.ok(resources.has(screen.resource), screen.resource);
    }
  });

  test('resources are exactly four: panel, admin, board and the static folder that holds the icon', () => {
    assert.deepEqual(manifest.resources, [
      { key: 'panel-ui', path: 'src/frontend/index.jsx' },
      { key: 'admin-ui', path: 'src/frontend/admin.jsx' },
      { key: 'board-ui', path: 'src/frontend/board.jsx' },
      { key: 'brand-assets', path: 'assets' },
    ]);
    assert.equal(manifest.resources.length, 4);
    assert.ok(manifest.resources.length <= 10);
    // No screen renders from the static folder, so the CLI never looks for an index.html in it.
    for (const screen of everyModule) assert.notEqual(screen.resource, 'brand-assets', screen.key);
  });

  test('the panel, the admin page, the board and the Rovo agent carry the app icon, from the app itself', () => {
    const withIcon = everyModule.filter((m) => m.icon !== undefined).map((m) => m.key);
    assert.deepEqual(withIcon.sort(), ['janus-admin', 'janus-agent', 'janus-board', 'janus-panel']);
    for (const key of withIcon) assert.equal(everyModule.find((m) => m.key === key).icon, ICON, key);
  });

  test('every icon reference names a declared resource and a file that exists in it', () => {
    const resources = new Map(manifest.resources.map((r) => [r.key, r.path]));
    const icons = everyModule.filter((m) => m.icon !== undefined);
    assert.equal(icons.length, 4);
    for (const m of icons) {
      const found = /^resource:([a-zA-Z0-9_-]+);([a-zA-Z0-9_-]+\.svg)$/.exec(m.icon);
      assert.ok(found, `${m.key}: ${m.icon}`);
      const [, key, file] = found;
      assert.ok(resources.has(key), `${m.key}: resource ${key} is not declared`);
      const dir = new URL(`../${resources.get(key)}/`, import.meta.url);
      assert.ok(statSync(dir).isDirectory(), `${m.key}: ${resources.get(key)} is not a folder`);
      const path = new URL(file, dir);
      assert.ok(existsSync(path) && statSync(path).isFile(), `${m.key}: ${resources.get(key)}/${file} does not exist`);
      assert.match(readFileSync(path, 'utf8'), /^<svg /, `${m.key}: ${file} is not an SVG`);
    }
  });

  test('no module key, title or name carries the old product name', () => {
    const old = new RegExp(['ship', 'fence'].join(''), 'i');
    assert.ok(everyModule.length >= 16);
    for (const m of everyModule) {
      for (const field of ['key', 'title', 'name']) {
        if (m[field] !== undefined) assert.doesNotMatch(String(m[field]), old, `${m.key} ${field}`);
      }
    }
    for (const r of manifest.resources) assert.doesNotMatch(r.key, old, r.key);
  });

  test('module keys, titles and names are the ones decided for Janus', () => {
    const named = (type) => modules[type].map((m) => [m.key, m.title ?? m.name]);
    assert.deepEqual(named('jira:issuePanel'), [['janus-panel', 'Janus release gate']]);
    assert.deepEqual(named('jira:adminPage'), [['janus-admin', 'Janus policy']]);
    assert.deepEqual(named('jira:projectPage'), [['janus-board', 'Release gates']]);
    assert.deepEqual(named('rovo:agent'), [['janus-agent', 'Janus']]);
    assert.deepEqual(named('rovo:mcp'), [['janus-mcp', 'Janus MCP']]);
    assert.deepEqual(named('jira:workflowValidator'), [['janus-gate-validator', 'Janus release gate']]);
  });

  test('names and conversation starters stay within the lengths the manifest schema allows', () => {
    for (const mcp of modules['rovo:mcp']) assert.ok(mcp.name.length <= 30, `${mcp.key}: ${mcp.name.length}`);
    for (const agent of modules['rovo:agent']) {
      assert.ok(agent.name.length <= 30, `${agent.key}: ${agent.name.length}`);
      for (const starter of agent.conversationStarters) assert.ok(starter.length <= 85, `${starter}: ${starter.length}`);
    }
    for (const a of modules.action) {
      for (const [name, input] of Object.entries(a.inputs || {})) assert.ok(input.description.length <= 255, `${a.key}.${name}: ${input.description.length}`);
    }
  });

  test('the app has no egress and no other permissions than its scopes', () => {
    assert.deepEqual(Object.keys(manifest.permissions), ['scopes']);
  });
});

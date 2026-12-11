// Renders a UI Kit screen offline, for the release board and the admin page tests.
//
// UI Kit itself needs the Forge bridge, so each of its components is replaced by a plain host
// element with the same name, and the screen's own code runs for real. `invoke` is whatever
// the test puts in `globalThis.__shipfenceInvoke`. This proves a screen's logic and wiring.
// It cannot prove how Jira draws a component.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
// The Forge CLI's own TypeScript turns the JSX into plain modules, as its bundler does.
const ts = createRequire(require.resolve('@forge/cli/package.json'))('typescript');
export const React = require('react');
const TestRenderer = require('react-test-renderer');
export const { act } = TestRenderer;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const url = (path) => pathToFileURL(path).href;
const src = (path) => new URL(`../../src/${path}`, import.meta.url);
export const srcUrl = (path) => url(src(path).pathname);
export const readSrc = (path) => readFileSync(src(path), 'utf8');
const dir = mkdtempSync(join(tmpdir(), 'shipfence-ui-'));
export const cleanup = () => rmSync(dir, { recursive: true, force: true });
export const reactUrl = url(require.resolve('react'));

/** Compile one source file into the temp folder, with its imports pointed at `imports`. */
export function build(name, source, imports) {
  let code = ts.transpileModule(source, { compilerOptions: { jsx: ts.JsxEmit.React, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  for (const [from, to] of Object.entries(imports)) {
    assert.ok(code.includes(`'${from}'`), `${name} imports ${from}`);
    code = code.replaceAll(`'${from}'`, `'${to}'`);
  }
  const file = join(dir, name);
  writeFileSync(file, code);
  return url(file);
}

const importedFrom = (source) =>
  /import (?:ForgeReconciler, )?\{([^}]+)\} from '@forge\/react';/
    .exec(source)[1]
    .split(',')
    .map((s) => s.trim())
    .filter((n) => n && n !== 'xcss');

/**
 * Stand-ins for every component the given screens import. A table renders its head, its
 * rows' cells and its empty view, and an empty state renders its description and action, so
 * what sits inside them runs too.
 */
export function buildUiKit(sources) {
  const custom = ['DynamicTable', 'EmptyState'];
  const names = [...new Set(sources.flatMap(importedFrom))].filter((n) => !custom.includes(n));
  return build(
    'ui-kit.mjs',
    `import React from 'react';
${names.map((n) => `export const ${n} = '${n}';`).join('\n')}
export const xcss = (style) => style;
export const DynamicTable = ({ caption, head, rows = [], emptyView, isLoading }) =>
  React.createElement('DynamicTable', { caption, isLoading },
    React.createElement('TableHead', null, head.cells.map((c) => React.createElement('HeadCell', { key: c.key }, c.content))),
    rows.length === 0 ? emptyView : rows.map((r) => React.createElement('Row', { key: r.key, rowKey: r.key, isHighlighted: r.isHighlighted }, r.cells.map((c) => React.createElement('Cell', { key: c.key, cellKey: c.key }, c.content)))));
export const EmptyState = ({ header, headingLevel, description, primaryAction }) => React.createElement('EmptyState', { header, headingLevel }, description, primaryAction);
const ForgeReconciler = { render: (element) => { globalThis.__shipfenceRoot = element; } };
export default ForgeReconciler;
`,
    { react: reactUrl },
  );
}

export const buildBridge = () =>
  build(
    'bridge.mjs',
    `export const invoke = (name, payload) => globalThis.__shipfenceInvoke(name, payload);
export const showFlag = (options) => globalThis.__shipfenceFlag(options);
`,
    {},
  );

// ---------------------------------------------------------------------------
// Reading a rendered tree
// ---------------------------------------------------------------------------
// The text a person would read, in order: an element's own text-bearing properties, then its
// children. Pieces of one sentence are joined as written; separate elements get a space.
const TEXT_PROPS = ['title', 'label', 'content', 'ariaLabel', 'value', 'caption', 'accountId', 'header'];
export function textOf(n) {
  if (typeof n === 'string') return n;
  const own = TEXT_PROPS.map((p) => n.props?.[p]).filter((v) => typeof v === 'string' && v !== '');
  const inner = n.children.map((c) => (typeof c === 'string' ? c : ` ${textOf(c)} `)).join('');
  return [...own, inner].join(' ').replace(/\s+/g, ' ').trim();
}
export const text = (r) => textOf(r.root);
export const all = (r, type) => r.root.findAll((n) => n.type === type);
export const button = (r, label) => r.root.findAll((n) => (n.type === 'Button' || n.type === 'LoadingButton') && textOf(n) === label);
export const headings = (r, as) => all(r, 'Heading').filter((h) => h.props.as === as).map(textOf);
export const click = (node) => act(async () => node.props.onClick());
export const settle = () =>
  act(async () => {
    await new Promise((resolve) => setImmediate(resolve));
  });

// Every screen a test mounts is unmounted after it, so no timer or state outlives its test.
const mounted = [];
export async function mountElement(element) {
  let r;
  await act(async () => {
    r = TestRenderer.create(element);
  });
  mounted.push(r);
  return r;
}
export async function unmountAll() {
  for (const r of mounted.splice(0)) await act(async () => r.unmount());
}

/**
 * Load a screen's entry module again and mount what it rendered. `replies` maps a resolver
 * name to its reply, a function of the payload, or an Error to reject with. Returns the
 * rendered tree and the list of calls made.
 */
export async function mountEntry(entryUrl, replies) {
  const calls = [];
  globalThis.__shipfenceInvoke = async (name, payload) => {
    calls.push([name, payload]);
    const reply = replies[name];
    if (reply instanceof Error) throw reply;
    return typeof reply === 'function' ? reply(payload) : reply;
  };
  globalThis.__shipfenceFlag = () => {};
  await import(`${entryUrl}?${Math.random()}`);
  const r = await mountElement(globalThis.__shipfenceRoot);
  await settle();
  return { r, calls };
}

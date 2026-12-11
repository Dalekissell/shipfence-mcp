// The demo seed writes Confluence pages. Its default space is REL, a space made for the demo, so a
// run with nothing set never writes into a space named OPS that a team may already use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const script = readFileSync(new URL('../scripts/seed_demo.sh', import.meta.url), 'utf8');

test('seed_demo.sh defaults CONFLUENCE_SPACE to REL', () => {
  assert.match(script, /^SPACE="\$\{CONFLUENCE_SPACE:-REL\}"$/m);
});

test('seed_demo.sh never names OPS', () => {
  assert.doesNotMatch(script, /\bOPS\b/);
});

test('seed_demo.sh space-not-found error names the space and how to set it', () => {
  assert.match(script, /Confluence space \$SPACE not found\. Set CONFLUENCE_SPACE/);
});

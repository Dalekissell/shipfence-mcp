// Offline equivalent of `forge lint` for CI and machines without a Forge login.
// Runs the Forge CLI's own client-side linters plus the manifest schema validator.
// `forge lint` (logged in) remains the source of truth before `forge deploy`.
import { createRequire } from 'node:module';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const lintPkg = require('@forge/cli/node_modules/@forge/lint');
const manifestPkg = require('@forge/cli/node_modules/@forge/manifest');
const yaml = require('@forge/cli/node_modules/yaml');

const walk = (dir) =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : /\.(js|jsx|ts|tsx)$/.test(p) ? [p] : [];
  });

const schema = await manifestPkg.validate(false, 'manifest.yml');
const manifest = yaml.parse(readFileSync('manifest.yml', 'utf8'));
// Feature-flag service stub: no gates on, no deprecated runtimes beyond what the schema knows.
const statsig = new Proxy({}, { get: (_, name) => async () => (/Runtimes$|List$/.test(String(name)) ? [] : false) });
const logger = { info: console.log, warn: console.warn, error: console.error, debug: () => {}, trace: () => {} };

const results = await lintPkg.lint(walk('src'), manifest, 'development', logger, statsig, { linter: { mode: 'client-side' } });
lintPkg.reportLintResults(logger, results, true);
const { errors, warnings } = lintPkg.problemCount(results);

const schemaErrors = (schema.errors || []).filter((e) => e.level !== 'warning');
for (const e of schema.errors || []) console.log(`manifest ${e.level || 'error'}: ${e.message}`);
console.log(`manifest schema: ${schema.success ? 'valid' : 'INVALID'}`);
console.log(`lint: ${errors} error(s), ${warnings} warning(s)`);
process.exit(errors || !schema.success || schemaErrors.length ? 1 : 0);

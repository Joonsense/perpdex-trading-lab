// Runs every scripts/*.test.mjs with node's test runner and prints one summary line.
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const files = readdirSync(new URL('.', import.meta.url)).filter((f) => f.endsWith('.test.mjs')).sort();
const failed = [];
for (const f of files) {
  const r = spawnSync(process.execPath, ['--no-warnings', '--test', new URL(f, import.meta.url).pathname], { encoding: 'utf8', timeout: 180_000 });
  if (r.status !== 0) { failed.push(f); process.stdout.write(`FAIL ${f}\n${(r.stdout + r.stderr).split('\n').filter((l) => /not ok|Error|assert/i.test(l)).slice(0, 6).join('\n')}\n`); }
}
console.log(`${files.length - failed.length}/${files.length} test files passed`);
process.exit(failed.length ? 1 : 0);

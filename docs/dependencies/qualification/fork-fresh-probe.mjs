import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { analyzeCommit } from '../../../github-action/analyze.mjs';
import { renderReport } from '../../../github-action/report.mjs';

const [headRef, number, base, head, checkedRef] = process.argv.slice(2);
const fixtures = {
  "v32-fresh-safe-probe": {
    "head": "a4cb5cd3bae86bf1faf413b7efae1c5849478669",
    "path": "examples/rehearsal/migrations/099_fresh_safe.sql",
    "status": "passed",
    "exit": 0,
    "sql": "ALTER TABLE public.customers ADD COLUMN note text;\n",
    "sha256": "4301e97cb79dc64abcca2ff1847a2f9c2832b1bd2cc382871eebfa7f0da99b84"
  },
  "v32-fresh-unsafe-probe": {
    "head": "86b267815c9c14caeeeaa5dabb1dc5a1df651fa5",
    "path": "examples/rehearsal/migrations/099_fresh_unsafe.sql",
    "status": "blocked",
    "exit": 1,
    "sql": "ALTER TABLE public.customers DROP COLUMN email;\n",
    "sha256": "baade468731b0240b95599d754dd20c609167576045c3ce2c27e97494b665438"
  }
};
const fixture = fixtures[headRef];
assert.ok(fixture && /^[a-f0-9]{40}$/.test(base));
assert.equal(head, fixture.head);
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
assert.equal(git('rev-parse', 'HEAD'), base);
assert.equal(git('rev-parse', checkedRef), head);
const forkPoint = git('merge-base', base, head);
assert.equal(git('diff', '--name-only', forkPoint, head), fixture.path);
const result = await analyzeCommit({ cwd: process.cwd(), base, head });
assert.equal(result.status, fixture.status);
assert.equal(result.exitCode, fixture.exit);
assert.equal(result.filesChecked, 1);
if (fixture.status === 'blocked') assert.ok(result.findings.some(finding => finding.severity === 'error'));
fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, renderReport(result) + '\n');
console.log(JSON.stringify({ number, base, head, filesChecked: result.filesChecked,
  status: result.status, analyzerExit: result.exitCode, commenting: 'not-configured',
  artifacts: 'not-configured', rehearsal: 'not-configured' }));

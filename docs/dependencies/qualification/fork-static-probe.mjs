import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { analyzeCommit } from '../../../github-action/analyze.mjs';
import { renderReport } from '../../../github-action/report.mjs';

const [number, base, head, checkedRef] = process.argv.slice(2);
const fixtures = {
  3: { head: 'eaec9a22a3d5fc4c02f7e78d1609608d440a89a2', path: 'examples/rehearsal/migrations/002_safe.sql', status: 'passed', exit: 0 },
  4: { head: '5ba6fdad405dac0f5d0ae47e1045d7628cbdd2e2', path: 'examples/rehearsal/migrations/002_unsafe.sql', status: 'blocked', exit: 1 }
};
const fixture = fixtures[number];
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
if (number === '4') assert.ok(result.findings.some(finding => finding.severity === 'error'));
fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, renderReport(result) + '\n');
console.log(JSON.stringify({ number, base, head, filesChecked: result.filesChecked,
  status: result.status, analyzerExit: result.exitCode, commenting: 'not-configured',
  artifacts: 'not-configured', rehearsal: 'not-configured' }));

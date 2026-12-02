import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function verifyArtifacts(scenario, dir) {
  assert.ok(['safe', 'unsafe', 'execution-failure', 'assertion-failure', 'rollback', 'timeout'].includes(scenario));
  assert.deepEqual(fs.readdirSync(dir).sort(), ['pgsafe-rehearsal.html', 'pgsafe-rehearsal.json']);
  const [html, json] = ['html', 'json'].map(format => {
    const file = path.join(dir, 'pgsafe-rehearsal.' + format);
    const stat = fs.lstatSync(file);
    assert.ok(stat.isFile() && stat.size > 0 && stat.size <= 8 * 1024 * 1024, 'Report must be a bounded regular file');
    const result = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(result, /closeout-canary|postgres(?:ql)?:\/\/[^\s]+|gh[pousr]_[a-z0-9]{12,}|<script\b/i);
    return result;
  });
  const report = JSON.parse(json);
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.pgsafeVersion, '3.1.0');
  assert.match(report.simulationId, /^[0-9a-f-]{36}$/);
  assert.ok(report.durationMs >= 0);
  assert.ok(html.startsWith('<!doctype html>') && html.includes(report.simulationId));
  assert.equal(report.environment.network, 'none');
  assert.equal(report.environment.publishedPorts, 0);
  assert.equal(report.cleanupError, undefined);
  const step = name => report.steps.find(item => item.stage === name);
  if (scenario !== 'timeout') {
    assert.match(report.serverVersion, /^16\./);
    assert.ok(step('migration')?.durationMs >= 0);
  }
  if (scenario === 'safe' || scenario === 'rollback') {
    assert.equal(report.status, 'completed');
    assert.equal(report.passed, true);
    assert.equal(step('verification')?.passed, true);
    assert.ok(report.locks.samples > 0);
  }
  if (scenario === 'unsafe') {
    assert.equal(report.status, 'completed');
    assert.equal(step('migration')?.passed, true);
    assert.equal(report.criticalStaticFindings, true);
    assert.equal(report.risk.category, 'critical');
    assert.equal(report.passed, false);
  }
  if (scenario === 'execution-failure' || scenario === 'assertion-failure') {
    const name = scenario === 'execution-failure' ? 'migration' : 'verification';
    assert.equal(report.status, 'failed');
    assert.equal(report.passed, false);
    assert.equal(step(name)?.error?.sqlState, name === 'migration' ? '22012' : 'P0001');
  }
  if (scenario === 'rollback') {
    assert.equal(report.rollback.schemaRestored, true);
    assert.equal(report.rollback.dataVerifiedByAssertions, true);
  }
  if (scenario === 'timeout') {
    assert.equal(report.status, 'timed-out');
    assert.equal(report.passed, false);
    assert.equal(report.failure.kind, 'overall-timeout');
  }
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [scenario, directory] = process.argv.slice(2);
  const report = verifyArtifacts(scenario, directory);
  console.log('Verified ' + scenario + ': ' + report.status + ', ' + report.simulationId);
}

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { studioLiveCase } from './studio-live.mjs';

export async function studioDatabaseCases({ page, studio, workspace, output, until, selectFile, quick }) {
  const host = process.platform === 'win32' ? 'npipe:////./pipe/docker_engine' : 'unix:///var/run/docker.sock';
  const probe = spawnSync('docker', ['--host', host, 'info', '--format', '{{.OSType}}'], {
    encoding: 'utf8', timeout: 10_000, windowsHide: true
  });
  const available = probe.status === 0 && probe.stdout.trim() === 'linux';
  if (process.platform === 'linux') assert.ok(available, 'Ubuntu qualification requires a Linux Docker engine');
  const containers = () => execFileSync('docker', ['--host', host, 'ps', '-aq', '--filter', 'label=com.pgsafe.rehearsal'],
    { encoding: 'utf8', timeout: 10_000, windowsHide: true }).trim().split(/\s+/).filter(Boolean).sort();
  const fixtures = {
    'rehearsal-schema.sql': 'CREATE TABLE public.customers(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, email text NOT NULL UNIQUE);',
    'rehearsal-expand.sql': 'ALTER TABLE public.customers ADD COLUMN note text;',
    'rehearsal-rollback.sql': 'ALTER TABLE public.customers DROP COLUMN note;',
    'rehearsal-verify.sql': "DO $$BEGIN IF (SELECT count(*) FROM public.customers WHERE note IS NULL) <> 10 THEN RAISE EXCEPTION 'Unexpected rows'; END IF; END$$;",
    'rehearsal-rollback-verify.sql': "DO $$BEGIN IF (SELECT count(DISTINCT email) FROM public.customers) <> 10 THEN RAISE EXCEPTION 'Unexpected rollback rows'; END IF; END$$;",
    'rehearsal-wait.sql': 'SELECT pg_sleep(25);'
  };
  for (const [file, sql] of Object.entries(fixtures)) fs.writeFileSync(path.join(workspace, file), sql);
  const pick = async (field, filename) => {
    await studio.locator('[data-sim-pick="' + field + '"]:not([data-directory])').click();
    await selectFile(path.join(workspace, filename));
    await until(async () => await studio.locator('#simulation-file-' + field).textContent() === filename, 'simulation input ' + field);
  };
  const launch = async () => {
    await studio.getByRole('button', { name: 'Run simulation', exact: true }).click();
    await page.getByRole('button', { name: 'Run Simulation', exact: true }).click();
  };
  const result = studio.locator('#simulation-report');
  const waitReport = previous => until(async () => {
    if (!(await result.isVisible())) return;
    const report = JSON.parse(await result.textContent());
    return report.simulationId === previous ? undefined : report;
  }, 'simulation report', 120_000);
  await studio.getByRole('button', { name: 'Simulation', exact: true }).click();
  await pick('target', 'rehearsal-expand.sql');
  await pick('baseline', 'rehearsal-schema.sql');
  await pick('verifySql', 'rehearsal-verify.sql');
  await pick('rollback', 'rehearsal-rollback.sql');
  await pick('rollbackVerifySql', 'rehearsal-rollback-verify.sql');
  await studio.getByLabel('Synthetic rows per table').fill('10');
  await studio.getByLabel('Capture dependency graphs').check();
  const before = available ? containers() : [];
  await launch();
  const report = await waitReport();
  if (!available) {
    assert.equal(report.failure.stage, 'docker');
    assert.match(report.failure.message, /Docker.*unavailable/i);
    fs.writeFileSync(path.join(output, 'docker-unavailable.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ case: 'desktop-rehearsal', result: 'infrastructure-blocked', observed: report.failure.kind }));
    return;
  }
  assert.equal(report.passed, true);
  assert.equal(report.rollback.schemaRestored, true);
  assert.equal(report.rollback.dataVerifiedByAssertions, true);
  assert.ok(report.dependencies.comparisons.migration.nodes.added.some(node => node.name === 'note'));
  assert.deepEqual(report.dependencies.comparisons.rollback.nodes, { added: [], removed: [], modified: [] });
  assert.deepEqual(containers(), before);
  fs.writeFileSync(path.join(output, 'studio-rehearsal.json'), JSON.stringify(report, null, 2));
  await studio.getByRole('button', { name: 'Dependencies', exact: true }).click();
  await studio.locator('#de-snapshot').selectOption('rollback');
  await until(async () => (await studio.locator('#de-impact').textContent()).includes('0 added · 0 removed · 0 modified'), 'rollback graph comparison');
  await page.screenshot({ path: path.join(output, 'studio-rollback-graph.png') });
  await studio.getByRole('button', { name: 'Simulation', exact: true }).click();
  await pick('target', 'rehearsal-wait.sql');
  await studio.getByLabel('Statement timeout (ms)').fill('30000');
  await launch();
  await studio.getByText('Rehearsal: migration', { exact: true }).waitFor({ timeout: 90_000 });
  await studio.locator('#simulation-cancel').click();
  const cancelled = await waitReport(report.simulationId);
  assert.equal(cancelled.status, 'cancelled');
  assert.deepEqual(containers(), before);
  console.log(JSON.stringify({ case: 'desktop-rehearsal-and-cancellation', result: 'passed', simulationId: report.simulationId }));
  await studioLiveCase({ page, workspace, output, until, selectFile, quick, host });
}

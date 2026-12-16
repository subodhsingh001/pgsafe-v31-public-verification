import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export async function studioLiveCase({ page, workspace, output, until, selectFile, quick, host }) {
  const name = 'pgsafe-desktop-catalog-' + randomBytes(8).toString('hex');
  const password = randomBytes(24).toString('hex');
  const docker = (args, env = process.env) => {
    try {
      return execFileSync('docker', ['--host', host, ...args], {
        timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', windowsHide: true, env
      }).trim();
    } catch {
      throw new Error('Disposable catalog Docker operation failed: ' + args[0]);
    }
  };
  let id;
  const label = 'com.pgsafe.desktop-catalog=' + name;
  try {
    id = docker(['run', '--detach', '--rm', '--name', name, '--label', label,
      '--publish', '127.0.0.1::5432', '--env', 'POSTGRES_PASSWORD', 'postgres:16'],
    { ...process.env, POSTGRES_PASSWORD: password });
    assert.match(id, /^[a-f0-9]{64}$/);
    const port = docker(['port', id, '5432/tcp']).match(/^127\.0\.0\.1:(\d+)$/)?.[1];
    assert.ok(port);
    const sql = statement => docker(['exec', id, 'psql', '-U', 'postgres', '-XAtq', '-v', 'ON_ERROR_STOP=1', '-c', statement]);
    await until(async () => docker(['exec', id, 'pg_isready', '-h', '127.0.0.1']).includes('accepting connections'), 'catalog server');
    sql('CREATE TABLE public.customers(id bigint PRIMARY KEY, email text); ' +
      'CREATE VIEW public.directory AS SELECT email FROM public.customers;');
    sql("CREATE ROLE pgsafe_catalog_reader LOGIN PASSWORD '" + password + "';");
    const filename = 'catalog-rename.sql';
    fs.writeFileSync(path.join(workspace, filename), 'ALTER TABLE public.customers RENAME COLUMN email TO renamed_email;');
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(modifier + '+o');
    await selectFile(path.join(workspace, filename));
    await page.getByRole('tab', { name: /catalog-rename\.sql/ }).first().waitFor();
    await page.keyboard.press('F1');
    await quick.fill('>PGSAFE');
    await page.locator('.quick-input-list').getByRole('option', { name: /PGSAFE: Generate Migration Plan/i }).first().click();
    await page.getByText('Inspect live PostgreSQL metadata', { exact: true }).click();
    const connection = await until(async () => {
      for (const frame of page.frames()) {
        if (await frame.getByRole('heading', { name: 'PGSAFE Connection Manager', exact: true }).count()) return frame;
      }
    }, 'connection manager');
    const inputs = { host: '127.0.0.1', port, database: 'postgres', user: 'pgsafe_catalog_reader',
      password, profileName: 'Disposable catalog qualification' };
    for (const [key, value] of Object.entries(inputs)) await connection.locator('#' + key).fill(value);
    await connection.locator('#tls').selectOption('local');
    await connection.getByRole('button', { name: 'Save / update' }).click();
    await connection.getByText('Profile saved.', { exact: true }).waitFor();
    await connection.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('tab', { name: /PGSAFE: Migration Studio/ }).first().click();
    const currentStudio = await until(async () => {
      for (const frame of page.frames()) {
        if (await frame.getByRole('heading', { name: 'PGSAFE Migration Studio', exact: true }).count()) return frame;
      }
    }, 'returned Migration Studio');
    await currentStudio.getByRole('button', { name: 'Dependencies', exact: true }).click();
    await currentStudio.getByRole('button', { name: 'Inspect saved connection' }).click();
    await page.getByText('Disposable catalog qualification', { exact: true }).first().click();
    await page.getByRole('button', { name: 'Inspect catalog', exact: true }).click();
    await currentStudio.getByRole('heading', { name: 'Catalog evidence', exact: true }).waitFor();
    const file = path.join(output, 'studio-live-catalog.json');
    await currentStudio.getByRole('button', { name: 'Export JSON', exact: true }).click();
    await selectFile(file);
    await until(async () => fs.existsSync(file), 'catalog evidence export');
    const exported = fs.readFileSync(file, 'utf8');
    assert.ok(!exported.includes(password), 'Catalog graph exposed a disposable credential');
    const { graph } = JSON.parse(exported);
    assert.equal(graph.source.mode, 'catalog');
    assert.ok(graph.edges.some(edge => edge.evidence.source === 'pg_rewrite/pg_depend'));
    assert.equal(sql("SELECT count(*) FROM information_schema.columns WHERE table_name='customers' AND column_name='email'"), '1');
    await page.screenshot({ path: path.join(output, 'studio-live-catalog.png') });
    console.log(JSON.stringify({ case: 'studio-live-catalog', result: 'passed', schemaUnchanged: true }));
  } catch (error) {
    throw new Error(String(error.message).replaceAll(password, '[redacted]'));
  } finally {
    const filter = ['--filter', 'label=' + label, '--filter', 'name=^/' + name + '$'];
    const owned = docker(['ps', '-aq', '--no-trunc', ...filter]);
    if (owned) {
      assert.match(owned, /^[a-f0-9]{64}$/);
      if (id) assert.equal(owned, id);
      docker(['rm', '--force', owned]);
    }
    assert.equal(docker(['ps', '-aq', ...filter]), '');
  }
}

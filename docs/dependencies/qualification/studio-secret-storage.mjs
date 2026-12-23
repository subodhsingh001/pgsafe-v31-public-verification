import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export async function studioSecretStorageCase({ page, workspace, output, until, selectFile, quick }) {
  const tls = process.env.PGSAFE_CLOSEOUT_TLS_DIR;
  assert.ok(tls && process.env.PGSAFE_REQUIRE_LIBSECRET === '1');
  const docker = (args, env = process.env) => execFileSync('docker', [
    '--host', 'unix:///var/run/docker.sock', ...args
  ], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 30_000, env }).trim();
  const ids = [];
  const run = randomBytes(10).toString('hex');
  const password = randomBytes(24).toString('hex');
  const adminPassword = randomBytes(24).toString('hex');
  const label = 'com.pgsafe.qualification=' + run;
  const profile = 'PGSAFE disposable TLS profile';
  const user = 'pgsafe_catalog_reader';

  const start = async kind => {
    const id = docker(['create', '--rm', '--label', label, '--publish', '127.0.0.1::5432',
      '--env', 'POSTGRES_PASSWORD', 'postgres:16', 'bash', '-ec', [
        'install -o postgres -g postgres -m 0600 /tmp/input.key /tmp/server.key',
        'install -o postgres -g postgres -m 0644 /tmp/input.crt /tmp/server.crt',
        'rm /tmp/input.key /tmp/input.crt',
        'exec docker-entrypoint.sh postgres -c ssl=on -c ssl_key_file=/tmp/server.key -c ssl_cert_file=/tmp/server.crt -c log_connections=on'
      ].join('\n')], { ...process.env, POSTGRES_PASSWORD: adminPassword });
    assert.match(id, /^[0-9a-f]{64}$/);
    ids.push(id);
    for (const ext of ['key', 'crt']) docker(['cp', path.join(tls, kind + '.' + ext), id + ':/tmp/input.' + ext]);
    docker(['start', id]);
    await until(async () => docker(['exec', id, 'pg_isready', '-h', '127.0.0.1']).includes('accepting connections'), 'TLS PostgreSQL ' + kind, 45_000);
    const port = docker(['port', id, '5432/tcp']).match(/^127\.0\.0\.1:(\d+)$/)?.[1];
    assert.ok(port);
    return { id, port };
  };
  const sql = (id, statement) => docker(['exec', id, 'psql', '-U', 'postgres', '-XAtq', '-v', 'ON_ERROR_STOP=1', '-c', statement]);
  const command = async () => {
    await page.keyboard.press('F1');
    await quick.waitFor();
    await quick.fill('>PGSAFE: Generate Migration Plan');
    await page.locator('.quick-input-list').getByRole('option', { name: /PGSAFE: Generate Migration Plan/i }).first().click();
    await page.getByText('Inspect live PostgreSQL metadata', { exact: true }).click();
    return until(async () => {
      for (const frame of page.frames()) {
        if (await frame.getByRole('heading', { name: 'PGSAFE Connection Manager', exact: true }).count()) return frame;
      }
    }, 'Connection Manager');
  };

  try {
    const trusted = await start('trusted');
    const untrusted = await start('untrusted');
    sql(trusted.id, 'CREATE TABLE public.customers(id bigint PRIMARY KEY, email text); ' +
      'CREATE VIEW public.directory AS SELECT email FROM public.customers; ' +
      "CREATE ROLE " + user + " LOGIN PASSWORD '" + password + "'; " +
      'ALTER ROLE ' + user + " SET log_statement = 'all';");
    const filename = 'catalog-rename.sql';
    fs.writeFileSync(path.join(workspace, filename), 'ALTER TABLE public.customers RENAME COLUMN email TO renamed_email;');
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(modifier + '+o');
    await selectFile(path.join(workspace, filename));
    const tab = page.getByRole('tab', { name: /catalog-rename\.sql/ }).first();
    await tab.waitFor();

    let connection = await command();
    const values = { host: '127.0.0.1', port: trusted.port, database: 'postgres', user, password, profileName: profile };
    for (const [key, value] of Object.entries(values)) await connection.locator('#' + key).fill(value);
    assert.equal(await connection.locator('#tls').inputValue(), 'verified');
    await connection.getByRole('button', { name: 'Save / update' }).click();
    await connection.getByText('Profile saved.', { exact: true }).waitFor();
    await connection.getByRole('button', { name: 'Cancel', exact: true }).click();

    await tab.click();
    connection = await command();
    await connection.locator('#profile').selectOption(profile);
    await connection.getByRole('button', { name: 'Load', exact: true }).click();
    await connection.getByText('Profile loaded.', { exact: true }).waitFor();
    // Compare the value without including credentials in an assertion or log.
    assert.ok(await connection.locator('#password').inputValue() === password, 'Stored credential did not round-trip');
    assert.equal(await connection.locator('#tls').inputValue(), 'verified');
    await connection.locator('#port').fill(untrusted.port);
    await connection.getByRole('button', { name: 'Test Connection', exact: true }).click();
    await connection.getByText(/TLS certificate (is not trusted|could not be verified)/).waitFor();
    await connection.getByRole('button', { name: 'Load', exact: true }).click();
    await connection.getByText('Profile loaded.', { exact: true }).waitFor();
    await connection.getByRole('button', { name: 'Test Connection', exact: true }).click();
    await connection.getByText('Connection successful. Schema has not yet been inspected.', { exact: true }).waitFor();
    await connection.getByRole('button', { name: 'Cancel', exact: true }).click();

    await page.getByRole('tab', { name: /PGSAFE: Migration Studio/ }).first().click();
    const studio = await until(async () => {
      for (const frame of page.frames()) {
        if (await frame.getByRole('heading', { name: 'PGSAFE Migration Studio', exact: true }).count()) return frame;
      }
    }, 'Migration Studio');
    await studio.getByRole('button', { name: 'Dependencies', exact: true }).click();
    await studio.getByRole('button', { name: 'Inspect saved connection' }).click();
    await page.getByText(profile, { exact: true }).first().click();
    await page.getByRole('button', { name: 'Inspect catalog', exact: true }).click();
    await studio.getByRole('heading', { name: 'Catalog evidence', exact: true }).waitFor();
    const report = path.join(output, 'studio-live-catalog.json');
    await studio.getByRole('button', { name: 'Export JSON', exact: true }).click();
    await selectFile(report);
    await until(async () => fs.existsSync(report), 'catalog report export');
    const exported = fs.readFileSync(report, 'utf8');
    assert.ok(!exported.includes(password) && !exported.includes(adminPassword), 'Catalog export contains a credential');
    const { graph } = JSON.parse(exported);
    assert.equal(graph.source.mode, 'catalog');
    assert.ok(graph.edges.some(edge => edge.evidence.source === 'pg_rewrite/pg_depend'));
    assert.equal(sql(trusted.id, "SELECT count(*) FROM information_schema.columns WHERE table_name='customers' AND column_name='email'"), '1');
    const logged = spawnSync('docker', ['--host', 'unix:///var/run/docker.sock', 'logs', trusted.id],
      { encoding: 'utf8', timeout: 10_000 });
    assert.equal(logged.status, 0, 'Could not read disposable PostgreSQL log');
    const logs = logged.stdout + logged.stderr;
    assert.ok(/connection authorized:.*user=pgsafe_catalog_reader.*SSL enabled/i.test(logs), 'Expected server-side TLS receipt');
    assert.ok(/statement: BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY/i.test(logs), 'Expected server-side read-only transaction receipt');

    await tab.click();
    connection = await command();
    await connection.locator('#profile').selectOption(profile);
    await connection.getByRole('button', { name: 'Delete', exact: true }).click();
    await connection.getByText('Profile deleted.', { exact: true }).waitFor();
    assert.equal(await connection.locator('#profile option').count(), 0);
    await connection.getByRole('button', { name: 'Cancel', exact: true }).click();
    await tab.click();
    connection = await command();
    await connection.locator('#loadProfile').waitFor();
    assert.equal(await connection.locator('#profile option').count(), 0);
    await connection.getByRole('button', { name: 'Cancel', exact: true }).click();
    console.log(JSON.stringify({ case: 'studio-secret-storage', result: 'passed', secureRoundTrip: true,
      rejectedUntrustedCertificate: true, verifiedTLS: true, readOnly: true, schemaUnchanged: true,
      redacted: true, deleted: true }));
  } catch (error) {
    throw new Error(String(error.message).replaceAll(password, '[redacted]').replaceAll(adminPassword, '[redacted]'));
  } finally {
    const failures = [];
    for (const id of ids) {
      try {
        const owned = docker(['ps', '-aq', '--no-trunc', '--filter', 'label=' + label, '--filter', 'id=' + id]);
        if (owned === id) docker(['rm', '--force', id]);
      } catch {
        failures.push(id);
      }
    }
    assert.equal(docker(['ps', '-aq', '--filter', 'label=' + label]), '', 'Disposable catalog containers remain');
    assert.deepEqual(failures, [], 'Disposable container cleanup returned an error');
  }
}

import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { studioSecretStorageCase } from './qualification/studio-secret-storage.mjs';
import { studioDatabaseCases } from './qualification/studio-docker.mjs';

const require = createRequire(new URL('../simulator/desktop-verification/package.json', import.meta.url));
const { chromium } = require('playwright-core');
const { resolveCliArgsFromVSCodeExecutablePath } = require('@vscode/test-electron');
const [executable, vsix, output] = process.argv.slice(2, 5).map(value => path.resolve(value));
const mode = process.argv[5];
const restricted = mode === '--restricted';
const profileOnly = mode === '--secret-storage';
const activationOnly = mode === '--activation-only';
const targeted = Boolean(process.env.PGSAFE_QUALIFICATION_PROBE_VSIX);
const qualification = mode === '--qualification';
assert.ok(executable && vsix && output);
if (restricted || qualification || profileOnly || activationOnly) {
  const expected = process.env.PGSAFE_EXPECTED_VSIX_SHA256 ??
    'ca0989f7363a4b87fd04acb4c6f6a234c590f1a887cbde5bc5115c1417a1c174';
  assert.match(expected, /^[a-f0-9]{64}$/);
  assert.equal(createHash('sha256').update(fs.readFileSync(vsix)).digest('hex'),
    expected);
}
fs.mkdirSync(output, { recursive: true });
const root = fs.mkdtempSync(path.join(output, 'isolated-studio-'));
const externalWorkspace = restricted || targeted;
const tempRoot = fs.realpathSync(os.tmpdir());
const workspace = externalWorkspace
  ? fs.mkdtempSync(path.join(tempRoot, 'pgsafe-fixture-'))
  : path.join(root, 'workspace');
const profile = path.join(root, 'profile');
const extensions = path.join(root, 'extensions');
const migration = path.join(workspace, 'migration.sql');
const schema = path.join(workspace, 'schema.sql');
const compared = path.join(workspace, 'comparison.sql');
const invalid = path.join(workspace, 'invalid.sql');
const settingsPath = path.join(profile, 'User', 'settings.json');
if (!externalWorkspace) fs.mkdirSync(workspace);
fs.mkdirSync(path.join(profile, 'User'), { recursive: true });
fs.writeFileSync(migration, 'ALTER TABLE public.customers DROP COLUMN email;');
fs.writeFileSync(schema, 'CREATE TABLE public.customers(id integer, email text); CREATE VIEW public.directory AS SELECT email FROM public.customers;');
fs.writeFileSync(compared, 'CREATE TABLE public.customers(id integer, note text);');
fs.writeFileSync(invalid, 'CREATE TABLE ;');
const settings = {
  'files.simpleDialog.enable': true, 'window.dialogStyle': 'custom', 'workbench.startupEditor': 'none',
  'git.enabled': false, 'breadcrumbs.enabled': false, 'workbench.tips.enabled': false,
  'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
  'security.workspace.trust.enabled': true, 'security.workspace.trust.startupPrompt': 'never',
  'security.workspace.trust.banner': 'always'
};
fs.writeFileSync(settingsPath, JSON.stringify(settings));
const fixtures = [99, 999, 9999].map(count => {
  const file = path.join(workspace, 'benchmark-' + count + '.sql');
  fs.writeFileSync(file, Array.from({ length: (count - 1) / 2 }, (_, i) =>
    'CREATE TABLE bench.item_' + i + '(id integer);').join('\n'));
  return { file, count };
});
const env = { ...process.env };
if (targeted) env.PGSAFE_ACTIVATION_RECEIPT = path.join(root, 'activation.json');
delete env.ELECTRON_RUN_AS_NODE;
const windows = process.platform === 'win32';
const install = path.dirname(executable);
const launcher = path.join(install, 'bin', 'code.cmd');
const versionDirectory = windows && fs.existsSync(launcher)
  ? fs.readFileSync(launcher, 'utf8').match(/\\([a-f0-9]{10})\\resources\\app\\out\\cli\.js"/i)?.[1] ?? ''
  : '';
const [cli, ...cliArgs] = windows
  ? [executable, path.join(install, versionDirectory, 'resources', 'app', 'out', 'cli.js')]
  : resolveCliArgsFromVSCodeExecutablePath(executable);
const invoke = (...args) => execFileSync(cli, [...cliArgs, '--user-data-dir', profile, '--extensions-dir', extensions, ...args],
  { encoding: 'utf8', timeout: 90_000, windowsHide: true, env: windows ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env });
console.log(invoke('--version'));
console.log(invoke('--install-extension', vsix));
if (targeted) console.log(invoke('--install-extension', process.env.PGSAFE_QUALIFICATION_PROBE_VSIX));
const installed = invoke('--list-extensions', '--show-versions');
assert.match(installed, /sukoaa\.pg-safe-migrate-vscode@0\.12\.0/);
if (targeted) {
  assert.match(installed, /pgsafe-qualification\.pgsafe-qualification-probe@0\.0\.1/);
  console.log(JSON.stringify({ case: 'desktop-install', executable: fs.realpathSync(executable),
    cli: fs.realpathSync(cli), installed: installed.split(/\r?\n/).filter(Boolean) }));
}
const port = await new Promise((resolve, reject) => {
  const socket = net.createServer();
  socket.on('error', reject);
  socket.listen(0, '127.0.0.1', () => { const address = socket.address(); socket.close(() => resolve(address.port)); });
});
const log = fs.openSync(path.join(root, 'desktop.log'), 'w');
const desktop = spawn(executable, ['--user-data-dir', profile, '--extensions-dir', extensions, ...((restricted || targeted) ? [] : ['--disable-workspace-trust']),
  ...(process.env.PGSAFE_REQUIRE_LIBSECRET === '1' ? ['--password-store=gnome-libsecret'] : []),
  '--skip-welcome', '--skip-release-notes', '--disable-updates', '--disable-gpu',
  '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + port, '--new-window', workspace,
  ...(targeted ? [] : [migration])],
  { env, windowsHide: true, stdio: ['ignore', log, log] });
fs.closeSync(log);
const until = async (fn, label, timeout = 30_000) => {
  const expires = performance.now() + timeout;
  while (performance.now() < expires) {
    const value = await fn().catch(() => undefined);
    if (value) return value;
    await delay(150);
  }
  throw new Error('Timed out waiting for ' + label);
};
let browser, page;
try {
  const endpoint = 'http://127.0.0.1:' + port;
  await until(async () => (await fetch(endpoint + '/json/version', { signal: AbortSignal.timeout(1000) })).ok, 'VS Code debug endpoint', 45_000);
  browser = await chromium.connectOverCDP(endpoint);
  page = await until(async () => browser.contexts().flatMap(context => context.pages()).find(target => target.url().includes('workbench')), 'workbench');
  const quick = page.locator('.quick-input-widget input[aria-controls="quickInput_list"]:visible').first();
  await page.locator('.monaco-workbench').waitFor();
  await page.bringToFront();
  if (targeted) {
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(modifier + '+p');
    await quick.waitFor();
    await quick.fill('migration.sql');
    await page.locator('.quick-input-list').getByText('migration.sql', { exact: true }).first().waitFor();
    await quick.press('Enter');
  }
  await page.locator('.editor-instance .monaco-editor').first().waitFor();
  if (targeted && !restricted) {
    const read = async () => JSON.parse(fs.readFileSync(env.PGSAFE_ACTIVATION_RECEIPT, 'utf8'));
    const initial = await until(read, 'extension host startup receipt', 45_000);
    assert.equal(path.relative(fs.realpathSync(initial.workspace[0]), fs.realpathSync(workspace)), '');
    assert.equal(initial.trusted, false, 'Expected a fresh Restricted Mode workspace');
    assert.equal(initial.activeAtStartup, false, 'PGSAFE must stay inactive before trust');
    await page.getByText('Restricted Mode', { exact: true }).first().click();
    await page.getByRole('button', { name: 'Trust', exact: true }).click();
    const active = await until(async () => {
      const receipt = await read();
      return receipt.trusted && receipt.finished ? receipt : undefined;
    }, 'trusted PGSAFE activation', 55_000);
    fs.writeFileSync(path.join(output, 'activation.json'), JSON.stringify({ restricted: initial, trusted: active }, null, 2));
    assert.equal(active.installed?.id, 'sukoaa.pg-safe-migrate-vscode');
    assert.equal(active.installed?.version, '0.12.0');
    assert.ok(path.relative(extensions, active.installed.path).split(path.sep)[0] === 'sukoaa.pg-safe-migrate-vscode-0.12.0');
    assert.ok(active.active, active.exception ?? 'Installed extension did not activate');
    assert.equal(active.commandRegistered, true);
    assert.equal(active.naturalActivation, true, 'PGSAFE needed an explicit diagnostic activation');
    console.log(JSON.stringify({ case: 'activation', status: 'passed', natural: active.naturalActivation, trusted: true }));
    await page.keyboard.press('Escape');
    const trustOverlay = page.locator('.monaco-modal-editor-block');
    if (await trustOverlay.isVisible()) {
      const close = page.locator('.monaco-modal-editor').locator('.codicon-close').first();
      if (await close.isVisible()) await close.click();
    }
    await trustOverlay.waitFor({ state: 'hidden', timeout: 8000 });
    await page.getByRole('tab', { name: /migration\.sql/ }).first().click();
  }
  if (restricted) {
    await page.getByText('Restricted Mode', { exact: false }).first().waitFor();
    await page.keyboard.press('F1');
    await quick.waitFor();
    await quick.fill('>PGSAFE');
    await quick.waitFor();
    assert.equal(await page.locator('.quick-input-list').getByText('PGSAFE: Generate Migration Plan', { exact: true }).count(), 0);
    await page.screenshot({ path: path.join(output, 'restricted-mode.png') });
    console.log(JSON.stringify({ case: 'workspace-trust', status: 'passed' }));
  } else {
  await page.keyboard.press('F1');
  await quick.waitFor();
  await quick.fill('>PGSAFE');
  await page.locator('.quick-input-list').getByRole('option', { name: /PGSAFE: Generate Migration Plan/i }).first().click();
  if (activationOnly) {
    await page.getByText('Generate without schema context', { exact: true }).waitFor();
    console.log(JSON.stringify({ case: 'trusted-command-palette', result: 'passed' }));
  } else {
  await page.getByText('Generate without schema context', { exact: true }).click();
  const studio = await until(async () => {
    for (const frame of page.frames()) {
      if (await frame.getByRole('heading', { name: 'PGSAFE Migration Studio', exact: true }).count()) return frame;
    }
  }, 'Studio');
  await studio.getByRole('button', { name: 'Dependencies', exact: true }).click();
  const selectFile = async file => {
    await quick.waitFor();
    await quick.fill(file);
    await quick.press('Enter');
  };
  if (profileOnly) {
    await studioSecretStorageCase({ page, workspace, output, until, selectFile, quick });
  } else {
  const choose = async (button, file) => {
    await studio.getByRole('button', { name: button, exact: true }).click();
    await selectFile(file);
    await until(async () => (await studio.locator('#de-status').textContent({ timeout: 1000 })).includes('loaded'), 'loaded graph');
  };
  await choose('Open schema', schema);
  assert.match(await studio.locator('#de-impact').textContent(), /Critical static findings/);
  await studio.locator('#de-graph g[aria-label*="customers.email"]').focus();
  await page.keyboard.press('Enter');
  assert.match(await studio.locator('#de-detail').textContent(), /customers\.email/);
  const canvas = studio.locator('#de-graph');
  const view = await canvas.getAttribute('viewBox');
  await studio.getByRole('button', { name: 'Zoom in' }).click();
  assert.notEqual(await canvas.getAttribute('viewBox'), view);
  await studio.getByRole('button', { name: 'Fit to screen' }).click();
  assert.equal(await canvas.getAttribute('viewBox'), view);
  await studio.locator('#de-type').selectOption('column');
  await studio.getByRole('button', { name: 'Collapse selected type' }).click();
  assert.match(await studio.locator('#de-counts').textContent(), /1 collapsed type/);
  await studio.getByRole('button', { name: 'Expand all types' }).click();
  await choose('Compare schema', compared);
  assert.match(await studio.locator('#de-impact').textContent(), /1 added/);
  const exported = path.join(root, 'dependency-report.html');
  await studio.getByRole('button', { name: 'Export HTML', exact: true }).click();
  await quick.waitFor();
  await quick.fill(exported);
  await quick.press('Enter');
  await until(async () => fs.existsSync(exported), 'HTML export');
  assert.match(fs.readFileSync(exported, 'utf8'), /^<!doctype html>/);
  await page.screenshot({ path: path.join(output, 'dependency-explorer.png') });

  if (qualification) {
    await canvas.press('ArrowRight');
    assert.notEqual(await canvas.getAttribute('viewBox'), view);
    await studio.getByRole('button', { name: 'Fit to screen' }).click();
    await studio.getByRole('button', { name: 'Open schema', exact: true }).click();
    await selectFile(invalid);
    await until(async () => (await studio.locator('#de-status').textContent()).includes('failed'), 'invalid SQL diagnostic');
    await studio.getByRole('button', { name: 'Open schema', exact: true }).click();
    await quick.waitFor();
    await quick.press('Escape');
    await until(async () => (await studio.locator('#de-status').textContent()).includes('cancelled'), 'cancelled schema choice');
    await choose('Open schema', schema);
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    for (const [format, pattern] of [['JSON', /^\s*\{/], ['SVG', /^<svg\b/], ['HTML', /^<!doctype html>/]]) {
      const file = path.join(output, 'dependency report é¡§å®¢.' + format.toLowerCase());
      await studio.getByRole('button', { name: 'Export ' + format, exact: true }).click();
      await selectFile(file);
      await until(async () => fs.existsSync(file), 'saved ' + format);
      assert.match(fs.readFileSync(file, 'utf8'), pattern);
    }
    fs.writeFileSync(settingsPath, JSON.stringify({ ...settings, 'workbench.colorTheme': 'Default Light Modern' }));
    await page.locator('.monaco-workbench.vs').waitFor();
    await page.screenshot({ path: path.join(output, 'dependency-light.png') });
    fs.writeFileSync(settingsPath, JSON.stringify({ ...settings, 'workbench.colorTheme': 'Default Dark Modern' }));
    await page.locator('.monaco-workbench.vs-dark').waitFor();
    await page.setViewportSize({ width: 880, height: 720 });
    const pane = await canvas.evaluate(element => ({ width: window.innerWidth, right: element.getBoundingClientRect().right }));
    assert.ok(pane.width <= 560 && pane.right <= pane.width + 1, JSON.stringify(pane));
    await page.screenshot({ path: path.join(output, 'dependency-dark-narrow.png') });
    await page.setViewportSize({ width: 1280, height: 800 });
    console.log(JSON.stringify({ case: 'dependency-qualification', paneWidth: pane.width, formats: ['json', 'html', 'svg'],
      keyboardPan: true, invalidSql: true, pickerCancellation: true, lightAndDark: true }));
    await page.keyboard.press(modifier + '+p');
    await quick.fill('migration.sql');
    await page.locator('.quick-input-list').getByText('migration.sql', { exact: true }).first().waitFor();
    await quick.press('Enter');
    const squiggle = page.locator('.editor-instance .squiggly-error').first();
    await squiggle.waitFor({ timeout: 20_000 });
    const location = await squiggle.boundingBox();
    assert.ok(location);
    await page.mouse.click(location.x + 3, location.y + location.height / 2);
    await page.keyboard.press(modifier + '+.');
    await page.getByText(/View safe migration guidance.*PG002/).first().waitFor();
    assert.equal(fs.readFileSync(migration, 'utf8'), 'ALTER TABLE public.customers DROP COLUMN email;');
    await page.screenshot({ path: path.join(output, 'quick-fix.png') });
    await page.keyboard.press('Escape');
    await page.getByRole('tab', { name: /PGSAFE: Migration Studio/ }).first().click();
    console.log(JSON.stringify({ case: 'quick-fix', status: 'passed' }));
  }
  for (const fixture of fixtures) {
    await choose('Open schema', fixture.file);
    const facts = await studio.evaluate(async () => {
      const search = document.getElementById('de-search');
      const start = performance.now();
      search.value = 'item_1';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return { paintMs: performance.now() - start, visibleNodes: document.querySelectorAll('#de-graph [tabindex]').length };
    });
    assert.ok(facts.visibleNodes > 0 && facts.visibleNodes <= 100);
    console.log(JSON.stringify({ objects: fixture.count, ...facts }));
  }
  console.log('Packaged Studio verified graph interaction, comparison, exports, and bounded rendering.');
  if (qualification) await studioDatabaseCases({ page, studio, workspace, output, until, selectFile, quick });
  }
  }
  }
} catch (error) {
  if (!profileOnly) await page?.screenshot({ path: path.join(output, 'dependency-explorer-failure.png') }).catch(() => {});
  throw error;
} finally {
  await browser?.close().catch(() => {});
  if (desktop.exitCode === null && desktop.signalCode === null) desktop.kill();
  if (targeted && !restricted) {
    const diag = [];
    if (fs.existsSync(env.PGSAFE_ACTIVATION_RECEIPT) && !fs.existsSync(path.join(output, 'activation.json'))) {
      fs.copyFileSync(env.PGSAFE_ACTIVATION_RECEIPT, path.join(output, 'activation.json'));
    }
    const logs = path.join(profile, 'logs');
    if (fs.existsSync(logs)) {
      for (const entry of fs.readdirSync(logs, { recursive: true })) {
        if (!/(?:^|[\\/])(?:exthost|renderer|main)\.log$/.test(entry)) continue;
        const lines = fs.readFileSync(path.join(logs, entry), 'utf8').split(/\r?\n/);
        diag.push(...lines.filter(line => /sukoaa\.pg-safe-migrate-vscode|pgsafe-qualification-probe|[Ee]xtension host|workspace trust/i.test(line))
          .slice(0, 100).map(line => ({ file: path.basename(entry), line: line.slice(0, 1024) })));
      }
    }
    fs.writeFileSync(path.join(output, 'extension-host.json'), JSON.stringify(diag, null, 2));
  }
  if (externalWorkspace) {
    const resolved = fs.realpathSync(workspace);
    assert.equal(path.relative(tempRoot, path.dirname(resolved)), '');
    assert.match(path.basename(resolved), /^pgsafe-fixture-[a-zA-Z0-9]+$/);
    fs.rmSync(resolved, { recursive: true, maxRetries: 4, retryDelay: 100 });
  }
}

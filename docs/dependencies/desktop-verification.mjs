import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { desktopTelemetry } from './qualification/desktop-telemetry.mjs';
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
const benchmarkOnly = mode === '--benchmark-only';
const targeted = Boolean(process.env.PGSAFE_QUALIFICATION_PROBE_VSIX);
const qualification = mode === '--qualification';
assert.ok(executable && vsix && output);
if (restricted || qualification || profileOnly || activationOnly || benchmarkOnly) {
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
  ...(benchmarkOnly ? ['--log', 'debug'] : []), '--skip-welcome', '--skip-release-notes', '--disable-updates', '--disable-gpu',
  '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + port, '--new-window', workspace,
  ...(targeted ? [] : [migration])],
  { env, windowsHide: true, stdio: ['ignore', log, log] });
fs.closeSync(log);
const trace = benchmarkOnly ? desktopTelemetry(output, profile, desktop) : undefined;
if (trace) process.once('SIGTERM', () => {
  trace.record('harness-signal', { signal: 'SIGTERM' });
  trace.finish();
  if (desktop.exitCode === null && desktop.signalCode === null) desktop.kill();
  process.exit(124);
});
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
  trace?.attach(browser, page);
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
  const findStudio = () => until(async () => {
    for (const frame of page.frames()) {
      if (!frame.isDetached() && await frame.getByRole('heading', { name: 'PGSAFE Migration Studio', exact: true }).isVisible()) return frame;
    }
  }, 'active Studio webview');
  let studio = await findStudio();
  const showDependencies = async () => {
    studio = await findStudio();
    const open = studio.getByRole('button', { name: 'Open schema', exact: true });
    if (!(await open.isVisible())) {
      await studio.getByRole('button', { name: 'Dependencies', exact: true }).click();
      await open.waitFor({ timeout: 8000 });
    }
  };
  await showDependencies();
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

  if (benchmarkOnly) {
    await studio.getByRole('button', { name: 'Open schema', exact: true }).click();
    await quick.waitFor();
    await quick.press('Escape');
    await until(async () => (await studio.locator('#de-status').textContent({ timeout: 1000 })).includes('cancelled'),
      'cancelled schema choice');
    const reports = path.join(output, 'unicode-reports');
    fs.mkdirSync(reports);
    for (const [format, name] of [
      ['JSON', 'dependency report \u9867\u5ba2.json'],
      ['HTML', 'R\u00e9sum\u00e9 \u0395\u03bb\u03bb\u03b7\u03bd\u03b9\u03ba\u03ac.html'],
      ['SVG', 'Cafe\u0301 \u062a\u062d\u0644\u064a\u0644.svg']
    ]) {
      const file = path.join(reports, name);
      await studio.getByRole('button', { name: 'Export ' + format, exact: true }).click();
      await selectFile(file);
      await until(async () => fs.existsSync(file), 'Unicode ' + format);
      const content = fs.readFileSync(file, 'utf8');
      if (format === 'JSON') assert.equal(JSON.parse(content).graph.schemaVersion, 1);
      if (format === 'HTML') assert.match(content, /^<!doctype html>/);
      if (format === 'SVG') assert.match(content, /^<svg\b/);
      trace.record('export', { intended: name, bytes: Buffer.byteLength(content),
        sha256: createHash('sha256').update(content).digest('hex') });
    }
  }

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
  if (benchmarkOnly) {
    await page.getByRole('tab', { name: /migration\.sql/ }).first().click();
    await page.getByRole('tab', { name: /PGSAFE: Migration Studio/ }).first().click();
  }
  await showDependencies();
  const metrics = trace ? await page.context().newCDPSession(page) : undefined;
  if (metrics) await metrics.send('Performance.enable');
  for (const fixture of fixtures) {
    const start = performance.now();
    trace?.record('benchmark-start', { objects: fixture.count });
    if (benchmarkOnly && await studio.locator('#de-search').isVisible()) await studio.locator('#de-search').fill('');
    await choose('Open schema', fixture.file);
    const countText = () => studio.locator('#de-counts').textContent({ timeout: 1000 });
    const counts = benchmarkOnly ? await until(async () => {
      const text = await countText();
      return text.includes(' of ' + fixture.count + ' matching objects') ? text : undefined;
    }, 'exact benchmark graph size ' + fixture.count, 20_000) : await countText();
    const openAndRenderMs = performance.now() - start;
    const facts = await studio.evaluate(() => Promise.race([
      new Promise(resolve => setTimeout(() => resolve(null), 5000)),
      new Promise(resolve => {
        const search = document.getElementById('de-search');
        const start = performance.now();
        search.value = 'item_1';
        search.dispatchEvent(new Event('input', { bubbles: true }));
        requestAnimationFrame(() => requestAnimationFrame(() => resolve({
          paintMs: performance.now() - start, visibleNodes: document.querySelectorAll('#de-graph [tabindex]').length,
          visibleEdges: document.querySelectorAll('#de-graph > path').length
        })));
      })
    ]));
    assert.ok(facts, 'Renderer missed its response deadline');
    assert.ok(facts.visibleNodes > 0 && facts.visibleNodes <= 100 && facts.visibleEdges <= 350);
    const memory = metrics ? (await metrics.send('Performance.getMetrics')).metrics
      .filter(item => ['JSHeapUsedSize', 'JSHeapTotalSize', 'TaskDuration', 'Nodes'].includes(item.name)) : undefined;
    const result = { objects: fixture.count, openAndRenderMs, ...facts, rendererMetrics: memory, counts };
    trace?.record('benchmark-complete', result);
    console.log(JSON.stringify(result));
  }
  await metrics?.detach();
  console.log('Packaged Studio verified graph interaction, comparison, exports, and bounded rendering.');
  if ((qualification || benchmarkOnly) && process.env.PGSAFE_OFFLINE_BENCHMARK_ONLY !== '1') await studioDatabaseCases({ page, studio, workspace, output, until, selectFile, quick });
  }
  }
  }
} catch (error) {
  trace?.failed(error);
  if (!profileOnly) await page?.screenshot({ path: path.join(output, 'dependency-explorer-failure.png') }).catch(() => {});
  throw error;
} finally {
  trace?.finish();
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

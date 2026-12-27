import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [vsix, evidence] = process.argv.slice(2, 4).map(value => path.resolve(value));
fs.mkdirSync(evidence, { recursive: true });
const require = createRequire(new URL('../../simulator/desktop-verification/package.json', import.meta.url));
const { downloadAndUnzipVSCode } = require('@vscode/test-electron');
let executable = process.argv[4] ?? await downloadAndUnzipVSCode({
  version: '1.148.0', cachePath: path.join(os.tmpdir(), 'pgsafe-v32-qualification-vscode')
});
if (process.platform === 'darwin') {
  const contents = executable.slice(0, executable.lastIndexOf('/Contents/') + '/Contents'.length);
  assert.ok(contents.endsWith('.app/Contents'));
  const binary = execFileSync('/usr/libexec/PlistBuddy', [
    '-c', 'Print :CFBundleExecutable', path.join(contents, 'Info.plist')
  ], { encoding: 'utf8' }).trim();
  assert.equal(path.basename(binary), binary);
  executable = path.join(contents, 'MacOS', binary);
  fs.accessSync(executable, fs.constants.X_OK);
}
if (process.platform === 'linux' && process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_OS === 'Linux') {
  const helper = path.join(path.dirname(executable), 'chrome-sandbox');
  assert.ok(fs.lstatSync(helper).isFile());
  execFileSync('sudo', ['chown', 'root:root', helper]);
  execFileSync('sudo', ['chmod', '4755', helper]);
}
const script = fileURLToPath(new URL('../desktop-verification.mjs', import.meta.url));
const modes = process.env.PGSAFE_DESKTOP_SCENARIO === 'benchmark-only' ? ['--benchmark-only']
  : process.env.PGSAFE_DESKTOP_SCENARIO === 'secret-storage' ? ['--secret-storage']
  : process.env.PGSAFE_DESKTOP_SCENARIO === 'activation-only' ? ['--activation-only']
    : ['--restricted', '--qualification'];
for (const mode of modes) {
  const run = spawnSync(process.execPath, [script, executable, vsix, evidence, mode], {
    encoding: 'utf8', timeout: 360_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024
  });
  if (mode === '--benchmark-only') fs.writeFileSync(path.join(evidence, 'desktop-supervisor.json'), JSON.stringify({
    status: run.status, signal: run.signal, error: run.error?.code ?? null
  }));
  fs.writeFileSync(path.join(evidence, mode.slice(2) + '.jsonl'), run.stdout ?? '');
  process.stdout.write(run.stdout ?? '');
  process.stderr.write(run.stderr ?? '');
  if (run.error) throw run.error;
  assert.equal(run.status, 0, 'Desktop scenario failed: ' + mode);
}

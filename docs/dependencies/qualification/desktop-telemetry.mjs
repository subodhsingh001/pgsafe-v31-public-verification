import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function desktopTelemetry(output, profile, desktop) {
  const started = Date.now();
  const file = path.join(output, 'desktop-lifecycle.jsonl');
  let cleanup = false;
  let failure;
  const record = (event, details = {}) => fs.appendFileSync(file, JSON.stringify({
    at: new Date().toISOString(), sinceStartMs: Date.now() - started, event, cleanup, ...details
  }) + '\n');
  record('runner', { platform: process.platform, arch: process.arch, cpu: os.availableParallelism(),
    totalMemory: os.totalmem(), freeMemory: os.freemem(), desktopPid: desktop.pid });
  desktop.on('error', error => record('process-error', { code: error.code }));
  desktop.on('exit', (code, signal) => record('process-exit', { code, signal }));
  desktop.on('close', (code, signal) => record('process-close', { code, signal }));
  const sample = () => {
    if (process.platform === 'win32' || !desktop.pid) return;
    try {
      const text = execFileSync('ps', ['-axo', 'pid=,ppid=,rss=,pcpu=,comm='],
        { encoding: 'utf8', timeout: 2000 });
      const rows = text.trim().split('\n').flatMap(line => {
        const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(.+)$/);
        return m ? [{ pid: +m[1], parent: +m[2], rssKiB: +m[3], cpuPercent: +m[4], executable: path.basename(m[5]) }] : [];
      });
      const family = new Set([desktop.pid]);
      for (let n = family.size; ; n = family.size) {
        for (const row of rows) if (family.has(row.parent)) family.add(row.pid);
        if (n === family.size) break;
      }
      record('resources', { freeMemory: os.freemem(), processes: rows.filter(row => family.has(row.pid)) });
    } catch (error) { record('resource-sample-error', { code: error.code }); }
  };
  const timer = setInterval(sample, 1500);
  timer.unref();
  const attach = (browser, page) => {
    browser.on('disconnected', () => record('browser-disconnected'));
    page.on('close', () => record('page-closed'));
    page.on('crash', () => record('renderer-crash'));
    page.on('pageerror', error => record('renderer-exception', { name: error.name }));
    for (const [kind, event] of [['frameattached', 'webview-attached'], ['framedetached', 'webview-detached'],
      ['framenavigated', 'webview-navigated']]) {
      page.on(kind, frame => {
        if (frame !== page.mainFrame()) record(event, { scheme: frame.url().split(':')[0] });
      });
    }
  };
  const finish = () => {
    cleanup = true;
    clearInterval(timer);
    record('cleanup-start', { failure, code: desktop.exitCode, signal: desktop.signalCode });
    const source = path.join(profile, 'logs');
    const selected = [];
    if (fs.existsSync(source)) {
      for (const item of fs.readdirSync(source, { recursive: true })) {
        if (!/^(?:main|renderer|exthost)\.log$/.test(path.basename(item))) continue;
        const scraps = fs.readFileSync(path.join(source, item), 'utf8').split(/\r?\n/)
          .filter(row => /crash|terminat|electron|disconnect|exit|shutdown|unresponsive|activation|webview|extension host|error|warn/i.test(row));
        selected.push({ log: item, lines: scraps.slice(-100).map(line => line.replace(/(?:postgres(?:ql)?:\/\/\S+|password\s*[:=]\s*\S+)/ig, '[redacted]').slice(0, 600)) });
      }
    }
    fs.writeFileSync(path.join(output, 'electron-logs.json'), JSON.stringify(selected, null, 2));
    if (process.platform === 'darwin') {
      const reports = path.join(os.homedir(), 'Library', 'Logs', 'DiagnosticReports');
      const findings = [];
      if (fs.existsSync(reports)) {
        for (const name of fs.readdirSync(reports)) {
          if (!/^(?:Code|Electron).*\.(?:ips|crash)$/i.test(name)) continue;
          const report = path.join(reports, name);
          const status = fs.lstatSync(report);
          if (!status.isFile() || status.mtimeMs < started || status.size > 5 * 1024 * 1024) continue;
          const raw = fs.readFileSync(report, 'utf8');
          let info = {};
          try { info = JSON.parse(raw.slice(raw.indexOf('\n') + 1)); } catch {}
          findings.push({ name, process: info.procName, pid: info.pid, parentPid: info.parentPid,
            exception: info.exception?.type, namespace: info.termination?.namespace, reason: info.termination?.indicator });
        }
      }
      fs.writeFileSync(path.join(output, 'macos-crashes.json'), JSON.stringify(findings, null, 2));
    }
  };
  return { record, attach, finish, failed(error) { failure = error.name; record('scenario-error', {
    name: failure, message: String(error.message).split('\n')[0].slice(0, 240)
  }); } };
}

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { normalizeConfig } from '../src/rehearsal/config.js';

const sha = value => /^[a-f0-9]{40}$/.test(value ?? '');
const safePath = value => typeof value === 'string' && value.length <= 500 && !/[:\\\x00-\x1f\x7f]/.test(value) &&
  value.split('/').every(segment => segment && segment !== '.' && segment !== '..');

export function trustedRevision(env, event) {
  const repository = event.repository;
  if (!['push', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME) ||
      repository?.full_name !== env.GITHUB_REPOSITORY ||
      !repository?.default_branch || env.GITHUB_REF !== 'refs/heads/' + repository.default_branch ||
      env.GITHUB_REF_PROTECTED !== 'true' || !sha(env.GITHUB_SHA) ||
      (env.GITHUB_EVENT_NAME === 'push' && (event.after !== env.GITHUB_SHA || event.ref !== env.GITHUB_REF || event.deleted))) {
    throw new Error('Simulation requires a protected default-branch push or manual dispatch in the repository.');
  }
  return env.GITHUB_SHA;
}

export function stageCommit(cwd, head, paths, destination, { allowMigrationDirectory = true } = {}) {
  const git = (args, limit = 1024 * 1024 + 1) => execFileSync('git',
    ['--no-replace-objects', '--literal-pathspecs', ...args], {
      cwd, timeout: 10_000, maxBuffer: limit, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' }
    });
  if (git(['cat-file', '-t', head]).toString().trim() !== 'commit') throw new Error('Expected a trusted commit');
  let total = 0;
  const treeEntries = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes).split('\0').filter(Boolean);
  const copy = (source, name, metadata) => {
    if (!safePath(source)) throw new Error('Invalid simulation SQL path');
    const [mode, type, hash] = metadata.split(' ');
    if (!['100644', '100755'].includes(mode) || type !== 'blob' || !sha(hash)) throw new Error('Simulation inputs must be regular tracked files');
    const size = Number(git(['cat-file', '-s', hash], 128).toString().trim());
    if (!Number.isSafeInteger(size) || size < 1 || size > 1024 * 1024 || (total += size) > 4 * 1024 * 1024) {
      throw new Error('Simulation input exceeds size bounds');
    }
    const data = git(['cat-file', 'blob', hash]);
    if (data.length !== size) throw new Error('Unexpected Git blob size');
    fs.writeFileSync(name, data, { flag: 'wx', mode: 0o600 });
  };
  const staged = {};
  for (const [key, source] of Object.entries(paths)) {
    if (!safePath(source)) throw new Error('Invalid simulation SQL path');
    const [entry, ...rest] = treeEntries(git(['ls-tree', '-z', head, '--', source]));
    const separator = entry?.indexOf('\t') ?? -1;
    if (separator < 0 || rest.length || entry.slice(separator + 1) !== source) throw new Error('Simulation input is absent from the trusted revision');
    const metadata = entry.slice(0, separator);
    const dir = path.join(destination, key);
    fs.mkdirSync(dir, { mode: 0o700 });
    if (allowMigrationDirectory && key === 'target' && metadata.startsWith('040000 tree ')) {
      const oid = metadata.split(' ')[2];
      if (!sha(oid)) throw new Error('Invalid migration tree');
      const files = treeEntries(git(['ls-tree', '-z', oid])).map(row => [row.slice(0, row.indexOf('\t')), row.slice(row.indexOf('\t') + 1)])
        .filter(([, file]) => file.toLowerCase().endsWith('.sql'));
      if (!files.length || files.length > 100) throw new Error('Expected 1–100 top-level SQL migrations');
      for (const [bits, name] of files) {
        if (!safePath(name) || name.includes('/')) throw new Error('Invalid migration filename');
        copy(source + '/' + name, path.join(dir, name), bits);
      }
      staged[key] = dir;
    } else {
      staged[key] = path.join(dir, path.posix.basename(source));
      copy(source, staged[key], metadata);
    }
  }
  return staged;
}

export async function runSimulation(env, { rehearse, render, stage = stageCommit } = {}) {
  const event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const head = trustedRevision(env, event);
  const dependencyCapture = env.PGSAFE_SIMULATION_DEPENDENCIES ?? 'false';
  if (!['true', 'false'].includes(dependencyCapture)) throw new Error('Invalid simulation dependencies input');
  const input = {
    target: env.PGSAFE_SIMULATION_MIGRATIONS,
    baseline: env.PGSAFE_SIMULATION_BASELINE || undefined,
    verifySql: env.PGSAFE_SIMULATION_VERIFY_SQL || undefined,
    rollback: env.PGSAFE_SIMULATION_ROLLBACK || undefined,
    rollbackVerifySql: env.PGSAFE_SIMULATION_ROLLBACK_VERIFY_SQL || undefined,
    workload: env.PGSAFE_SIMULATION_WORKLOAD || 'none',
    workloadSql: env.PGSAFE_SIMULATION_WORKLOAD_SQL || undefined,
    rows: Number(env.PGSAFE_SIMULATION_ROWS ?? 0),
    concurrency: Number(env.PGSAFE_SIMULATION_CONCURRENCY ?? 2),
    timeoutSeconds: Number(env.PGSAFE_SIMULATION_TIMEOUT ?? 90),
    failOn: env.PGSAFE_SIMULATION_FAIL_ON || 'high',
    postgresVersion: env.PGSAFE_POSTGRES_VERSION || '16', format: 'json',
    ...(dependencyCapture === 'true' && { dependencies: true })
  };
  normalizeConfig(input);
  const reportEnabled = env.PGSAFE_SIMULATION_REPORT ?? 'false';
  if (!['true', 'false'].includes(reportEnabled)) throw new Error('Invalid simulation report input');
  const reportFormat = env.PGSAFE_SIMULATION_REPORT_FORMAT ?? 'json';
  const artifactName = env.PGSAFE_SIMULATION_ARTIFACT_NAME ?? 'pgsafe-rehearsal';
  if (!['json', 'html', 'both'].includes(reportFormat) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(artifactName)) {
    throw new Error('Invalid simulation report format or artifact name');
  }
  const paths = Object.fromEntries(['target', 'baseline', 'verifySql', 'rollback', 'rollbackVerifySql', 'workloadSql'].filter(key => input[key]).map(key => [key, input[key]]));
  const working = fs.mkdtempSync(path.join(env.RUNNER_TEMP, 'pgsafe-simulation-'));
  const artifactDir = path.join(working, 'artifact');
  let reportPath;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try {
    const staged = stage(env.GITHUB_WORKSPACE, head, paths, working);
    const report = await rehearse({ ...input, ...staged }, { root: working, signal: controller.signal });
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, 'PGSAFE rehearsal: ' + report.status + ' · ' + report.risk.category + ' observed risk.\n');
    fs.appendFileSync(env.GITHUB_OUTPUT, 'simulation-status=' + report.status + '\n');
    if (reportEnabled === 'true') {
      fs.mkdirSync(artifactDir, { mode: 0o700 });
      const formats = reportFormat === 'both' ? ['json', 'html'] : [reportFormat];
      for (const format of formats) {
        fs.writeFileSync(path.join(artifactDir, 'pgsafe-rehearsal.' + format), render(report, format) + '\n', { flag: 'wx', mode: 0o600 });
      }
      const destination = formats.length > 1 ? artifactDir : path.join(artifactDir, 'pgsafe-rehearsal.' + reportFormat);
      fs.appendFileSync(env.GITHUB_OUTPUT, 'report=' + destination + '\nartifact-name=' + artifactName + '\n');
      reportPath = destination;
    }
    return report.passed ? 0 : report.infrastructureFailure ? 2 : 1;
  } finally {
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
    for (const key of Object.keys(paths)) fs.rmSync(path.join(working, key), { recursive: true, force: true });
    if (!reportPath) {
      fs.rmSync(artifactDir, { recursive: true, force: true });
      fs.rmdirSync(working);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [{ rehearse }, { renderReport }] = await Promise.all([import('../src/rehearsal.js'), import('../src/rehearsal/report.js')]);
    process.exitCode = await runSimulation(process.env, { rehearse, render: renderReport });
  } catch {
    console.error('PGSAFE rehearsal Action failed. Check protected default-branch context, tracked SQL paths, input limits and Docker.');
    process.exitCode = 2;
  }
}

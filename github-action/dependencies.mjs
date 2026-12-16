import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { trustedRevision, stageCommit } from './simulate.mjs';
import { graphFile } from '../src/dependencies/cli.js';
import { migrationImpact } from '../src/dependencies/impact.js';
import { renderDependencyReport } from '../src/dependencies/report.js';
import { readBounded } from '../src/rehearsal/config.js';
import { sqlLimit } from '../src/dependencies/offline.js';

export async function runDependencies(env) {
  const revision = trustedRevision(env, JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8')));
  const target = env.PGSAFE_DEPENDENCY_MIGRATION;
  const schema = env.PGSAFE_DEPENDENCY_SCHEMA;
  const artifactName = env.PGSAFE_DEPENDENCY_ARTIFACT_NAME ?? 'pgsafe-dependency-impact';
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(artifactName)) throw new Error('Invalid dependency artifact name');
  if (!target?.toLowerCase().endsWith('.sql') || !/\.(sql|json)$/i.test(schema ?? '')) throw new Error('Expected tracked input files');
  const working = fs.mkdtempSync(path.join(env.RUNNER_TEMP, 'pgsafe-dependencies-'));
  let artifact;
  try {
    const staged = stageCommit(env.GITHUB_WORKSPACE, revision, { target, schema }, working, { allowMigrationDirectory: false });
    const graph = await graphFile(staged.schema);
    const report = await migrationImpact(graph, readBounded(staged.target, sqlLimit), {
      file: path.posix.basename(target), postgresVersion: Number(env.PGSAFE_POSTGRES_VERSION ?? 16)
    });
    const output = path.join(working, 'report');
    fs.mkdirSync(output, { mode: 0o700 });
    for (const format of ['json', 'html']) {
      fs.writeFileSync(path.join(output, 'pgsafe-impact.' + format), renderDependencyReport(report, format), { flag: 'wx', mode: 0o600 });
    }
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, '### PGSAFE dependency impact\n\n' + graph.nodes.length + ' objects, ' +
      graph.edges.length + ' relationships. ' + report.analysis.length + ' operations reviewed. Critical static findings: ' +
      (report.criticalStaticFindings ? 'yes' : 'no') + '. See the artifact for offline evidence and coverage.\n');
    fs.appendFileSync(env.GITHUB_OUTPUT, 'report=' + output + '\nartifact-name=' + artifactName + '\n');
    artifact = output;
    return report.criticalStaticFindings ? 1 : 0;
  } finally {
    for (const folder of ['target', 'schema', ...(!artifact ? ['report'] : [])]) {
      fs.rmSync(path.join(working, folder), { recursive: true, force: true });
    }
    if (!artifact) fs.rmdirSync(working);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = await runDependencies(process.env); }
  catch {
    console.error('PGSAFE dependency report failed. Check the protected revision, tracked inputs and report bounds.');
    process.exitCode = 2;
  }
}

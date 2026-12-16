import fs from 'node:fs';
import path from 'node:path';
import { Command } from 'commander';
import { rehearse } from '../rehearsal.js';
import { checkedPath, readBounded } from './config.js';
import { renderReport, safeText } from './report.js';

const pathKeys = ['target', 'baseline', 'verifySql', 'rollback', 'rollbackVerifySql', 'workloadSql'];
const number = value => Number(/^[0-9]+$/.test(value) ? value : NaN);

export async function simulationCommand(args) {
  const command = new Command().name('pgsafe simulate').description('Rehearse migrations in a disposable Docker PostgreSQL container')
    .argument('[target]', 'SQL file or top-level migration directory')
    .option('--config <file>', 'JSON rehearsal configuration')
    .option('--postgres-version <major>', 'PostgreSQL 14–18')
    .option('--baseline <file>', 'Baseline SQL')
    .option('--verify-sql <file>', 'Post-migration assertion SQL')
    .option('--rollback <file>', 'Explicit rollback SQL')
    .option('--rollback-verify-sql <file>', 'Post-rollback assertion SQL')
    .option('--transaction <policy>', 'script or file')
    .option('--rows <count>', 'Synthetic rows per table', number)
    .option('--seed <integer>', 'Synthetic and workload seed', number)
    .option('--workload <mode>', 'none, read, write, mixed or custom')
    .option('--workload-sql <file>', 'Custom workload SQL')
    .option('--concurrency <count>', 'Concurrent workload sessions', number)
    .option('--workload-ms <milliseconds>', 'Workload duration per phase', number)
    .option('--warmup-ms <milliseconds>', 'Unmeasured workload warm-up', number)
    .option('--timeout-seconds <seconds>', 'Overall deadline', number)
    .option('--lock-timeout-ms <milliseconds>', 'PostgreSQL lock timeout', number)
    .option('--statement-timeout-ms <milliseconds>', 'PostgreSQL statement timeout', number)
    .option('--sample-ms <milliseconds>', 'Lock polling interval', number)
    .option('--dependencies', 'Capture and compare PostgreSQL dependency graphs')
    .option('--fail-on <category>', 'low, moderate, high or critical')
    .option('--max-p95-ms <milliseconds>', 'Maximum P95 workload latency', number)
    .option('--max-workload-errors <count>', 'Maximum failures per workload phase', number)
    .option('--format <format>', 'text, json or html')
    .option('--output <file>', 'Create a report file')
    .action(async (target, options) => {
      const controller = new AbortController();
      const abort = () => controller.abort();
      process.once('SIGINT', abort);
      process.once('SIGTERM', abort);
      try {
        const { config: configPath, output, ...overrides } = options;
        let config = {};
        if (configPath) {
          const absolute = checkedPath(configPath);
          try { config = JSON.parse(readBounded(absolute, 32 * 1024)); }
          catch { throw new Error('Could not read a JSON simulation configuration of at most 32 KiB'); }
          if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Expected a simulation configuration object');
          for (const key of pathKeys) {
            if (typeof config[key] === 'string' && config[key].trim()) config[key] = path.resolve(path.dirname(absolute), config[key]);
          }
        }
        config = { ...config, ...overrides, ...(target ? { target } : {}) };
        const report = await rehearse(config, {
          signal: controller.signal, progress: stage => process.stderr.write('PGSAFE rehearsal: ' + stage + '\n')
        });
        const rendered = renderReport(report, config.format ?? 'text') + '\n';
        if (output) fs.writeFileSync(output, rendered, { flag: 'wx' });
        else process.stdout.write(rendered);
        process.exitCode = report.passed ? 0 : report.infrastructureFailure ? 2 : 1;
      } catch (error) {
        process.stderr.write('Error: ' + safeText(error.message) + '\n');
        process.exitCode = 2;
      } finally {
        process.removeListener('SIGINT', abort);
        process.removeListener('SIGTERM', abort);
      }
    });
  await command.parseAsync(args, { from: 'user' });
}

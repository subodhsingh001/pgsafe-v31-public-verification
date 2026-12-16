import fs from 'node:fs';
import path from 'node:path';
import { Command, Option } from 'commander';
import { inspectionConnectionConfig, withReadOnlyInspection } from '../db-inspect.js';
import { checkedPath, readBounded } from '../rehearsal/config.js';
import { catalogGraph } from './catalog.js';
import { compareGraphs } from './graph.js';
import { migrationImpact } from './impact.js';
import { contextGraph, offlineGraph, sqlLimit } from './offline.js';
import { filterGraph, renderDependencyReport } from './report.js';

export async function graphFile(file, signal) {
  const pathname = checkedPath(file);
  const contents = readBounded(pathname, sqlLimit);
  return path.extname(pathname).toLowerCase() === '.json'
    ? contextGraph(JSON.parse(contents))
    : offlineGraph(contents, { file: path.basename(pathname), signal });
}

export async function dependencyCommand(name, args) {
  const impact = name === 'impact';
  const command = new Command().name('pgsafe ' + name)
    .description(impact ? 'Review potential migration impact with dependency evidence' : 'Explore PostgreSQL object dependencies')
    .argument('[input]', impact ? 'migration SQL file' : 'SQL schema or reviewed schema-context JSON')
    .option('--live', 'Authorize read-only catalog inspection using DATABASE_URL')
    .option('--schema-name <name>', 'Filter visible objects by schema')
    .option('--kind <kind>', 'Filter visible objects by object kind')
    .option('--search <text>', 'Filter visible objects by name')
    .option('--depth <number>', 'Dependency depth, 1–20', '6')
    .option('--output <file>', 'Create a report file')
    .addOption(new Option('--format <format>', 'Report format').choices(['text', 'json', 'html', 'svg']).default('text'));
  if (impact) command.option('--schema <file>', 'SQL schema or reviewed schema-context JSON');
  else command.option('--compare <file>', 'Compare with a second offline schema file');
  command.action(async (input, options) => {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once('SIGINT', cancel);
    process.once('SIGTERM', cancel);
    try {
      const source = impact ? options.schema : input;
      const depth = Number(options.depth);
      if ((impact && !input) || (!!source === !!options.live) || (options.compare && options.live)) {
        throw new Error('Choose one schema input or explicit --live inspection.');
      }
      if (!/^\d+$/.test(options.depth) || !Number.isInteger(depth) || depth < 1 || depth > 20) {
        throw new Error('Depth must be an integer from 1 to 20.');
      }
      const signal = controller.signal;
      const graph = options.live
        ? await withReadOnlyInspection(inspectionConnectionConfig(process.env.DATABASE_URL),
          query => catalogGraph(query, { signal }), { signal, repeatable: true })
        : await graphFile(source, signal);
      const filter = { schema: options.schemaName, kind: options.kind, search: options.search, depth };
      const hasFilter = !!(filter.schema || filter.kind || filter.search);
      const filtered = hasFilter ? filterGraph(graph, filter) : graph;
      let report = filtered;
      if (impact) {
        const sql = readBounded(checkedPath(input), sqlLimit);
        report = await migrationImpact(graph, sql, { file: path.basename(input), depth, signal });
        if (hasFilter) report.view = { nodeIds: filtered.nodes.map(node => node.id), truncated: filtered.coverage.truncated };
      } else if (options.compare) {
        report = { schemaVersion: 1, graph: filtered, comparison: compareGraphs(graph, await graphFile(options.compare, signal)) };
      }
      signal.throwIfAborted();
      const text = renderDependencyReport(report, options.format) + '\n';
      if (options.output) fs.writeFileSync(options.output, text, { flag: 'wx', mode: 0o600 });
      else process.stdout.write(text);
      process.exitCode = report.criticalStaticFindings ? 1 : 0;
    } catch (error) {
      const safe = new Set(['Choose one schema input or explicit --live inspection.', 'Depth must be an integer from 1 to 20.']);
      process.stderr.write((signalError(controller) ?? (safe.has(error.message) ? error.message :
        'Dependency analysis failed. Check readable inputs, PostgreSQL syntax or connection settings, graph limits and output path.')) + '\n');
      process.exitCode = 2;
    } finally {
      process.removeListener('SIGINT', cancel);
      process.removeListener('SIGTERM', cancel);
    }
  });
  await command.parseAsync(args, { from: 'user' });
}

const signalError = controller => controller.signal.aborted ? 'Dependency analysis cancelled.' : null;

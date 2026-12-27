import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const root = pathToFileURL(path.resolve(process.argv[2] ?? '.') + path.sep);
const { offlineGraph } = await import(new URL('src/dependencies/offline.js', root));
const { filterGraph, renderDependencyReport } = await import(new URL('src/dependencies/report.js', root));
await offlineGraph('CREATE TABLE warmup(id int);');

for (const objects of [99, 999, 9999]) {
  const sql = Array.from({ length: (objects - 1) / 2 },
    (_, i) => 'CREATE TABLE bench.item_' + i + ' (id integer);').join('\n');
  const runs = [];
  for (let i = 0; i < 5; i++) {
    global.gc?.();
    const before = process.memoryUsage();
    const elapsed = performance.now();
    const graph = await offlineGraph(sql);
    const buildMs = performance.now() - elapsed;
    const built = process.memoryUsage();
    assert.equal(graph.nodes.length, objects);
    assert.equal(graph.coverage.truncated, false);
    const search = performance.now();
    const filtered = filterGraph(graph, { search: 'item_1', depth: 3 });
    const searchMs = performance.now() - search;
    const render = performance.now();
    const svg = renderDependencyReport(filtered, 'svg');
    const svgMs = performance.now() - render;
    assert.ok(svg.startsWith('<svg'));
    runs.push({ buildMs, searchMs, svgMs, heapDelta: built.heapUsed - before.heapUsed,
      rss: built.rss, edges: graph.edges.length });
  }
  runs.sort((a, b) => a.buildMs - b.buildMs);
  console.log(JSON.stringify({ objects, medianBuild: runs[2], samples: runs }));
}

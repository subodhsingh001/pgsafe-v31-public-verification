import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, lstatSync } from 'node:fs';
import { join } from 'node:path';

const [scenario, directory] = process.argv.slice(2);
const offline = ['safe', 'cascade', 'restrict'].includes(scenario);
const base = offline ? 'pgsafe-impact' : 'pgsafe-rehearsal';
assert.ok(offline || ['rollback', 'cascade-rehearsal', 'restrict-rehearsal', 'execution-failure'].includes(scenario));
const names = ['html', 'json'].map(ext => base + '.' + ext);
assert.deepEqual(readdirSync(directory).sort(), names);
const receipts = [];
const [html, json] = names.map(name => {
  const file = join(directory, name);
  const stat = lstatSync(file);
  assert.ok(stat.isFile() && stat.size > 0 && stat.size < 8 * 1024 * 1024, 'Expected a bounded regular report');
  const bytes = readFileSync(file);
  receipts.push({ name, sha256: createHash('sha256').update(bytes).digest('hex') });
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
});
assert.match(html, /^<!doctype html>/);
assert.match(html, /Content-Security-Policy[^>]+default-src 'none'/i);
for (const content of [html, json]) {
  assert.doesNotMatch(content, /<script\b|postgres(?:ql)?:\/\/|closeout-canary/i);
}
const report = JSON.parse(json);
const graphIds = (graph, mode) => {
  assert.equal(graph.schemaVersion, 1);
  assert.equal(graph.coverage.truncated, false);
  assert.equal(graph.source.mode, mode);
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  assert.equal(nodes.size, graph.nodes.length);
  for (const { from, to } of graph.edges) assert.ok(nodes.has(from) && nodes.has(to));
  return nodes;
};
const find = (nodes, schema, name, kind, parent = '') => [...nodes.values()].find(node => node.schema === schema &&
  node.name === name && node.kind === kind && (node.parent ?? '') === parent);
assert.equal(report.schemaVersion, 1);
if (offline) {
  const nodes = graphIds(report.graph, 'offline-sql');
  assert.ok(html.includes(report.graph.nodes.length + ' objects · ' + report.graph.edges.length + ' dependencies'));
  assert.match(html, /<svg[^>]+role="img"/);
  const id = find(nodes, 'billing', 'id', 'column', 'accounts');
  const foreignKey = find(nodes, 'sales', 'orders_account_fk', 'foreign-key', 'orders');
  const view = find(nodes, 'sales', 'open_accounts', 'view');
  const cachedView = find(nodes, 'sales', 'accounts_cache', 'materialized-view');
  assert.ok(id && foreignKey && view && cachedView);
  assert.ok(report.graph.edges.some(edge => edge.from === foreignKey.id && edge.to === id.id &&
    edge.relationship === 'foreign-key-reference' && edge.evidence.source === 'PostgreSQL AST'));
  if (scenario === 'safe') {
    assert.equal(report.criticalStaticFindings, false);
    assert.deepEqual(report.findings, []);
    assert.doesNotMatch(html, /PG002/);
  } else {
    assert.ok(report.criticalStaticFindings);
    assert.ok(report.findings.some(finding => finding.ruleId === 'PG002' && finding.severity === 'error'));
    const change = report.analysis.find(operation => operation.operation === 'drop-column');
    assert.deepEqual(change.targets, [id.id]);
    assert.equal(change.behavior, scenario === 'cascade' ? 'DROP_CASCADE' : 'DROP_RESTRICT');
    assert.ok(html.includes('resolved · ' + scenario.toUpperCase()));
    assert.equal(change.resolution, 'resolved');
    assert.ok(change.affected.some(item => item.id === foreignKey.id && item.reachability === 'direct'));
    assert.ok(change.affected.some(item => item.id === view.id && item.reachability === 'direct'));
    assert.ok(change.affected.some(item => item.id === cachedView.id && item.reachability === 'transitive'));
    assert.match(html, /PG002/);
    assert.match(html, /sales\.accounts_cache.*transitive/);
  }
} else {
  const embedded = html.match(/<summary>Full report data<\/summary><pre>([\s\S]+?)<\/pre>/)?.[1];
  assert.ok(embedded, 'HTML must carry the complete report');
  const entities = { quot: '"', '#39': "'", lt: '<', gt: '>', amp: '&' };
  assert.deepEqual(JSON.parse(embedded.replace(/&(quot|#39|lt|gt|amp);/g, (_, name) => entities[name])), report);
  assert.equal(report.pgsafeVersion, '3.2.0');
  assert.match(report.serverVersion, /^16\./);
  assert.equal(report.environment.network, 'none');
  assert.equal(report.environment.publishedPorts, 0);
  assert.equal(report.cleanupError, undefined);
  assert.deepEqual(report.dependencies.limitations, []);
  const baseline = graphIds(report.dependencies.snapshots.baseline, 'catalog');
  const migrated = graphIds(report.dependencies.snapshots.migration, 'catalog');
  const id = find(baseline, 'billing', 'id', 'column', 'accounts');
  const view = find(baseline, 'sales', 'open_accounts', 'view');
  assert.ok(report.dependencies.snapshots.baseline.edges.some(edge => edge.from === view.id && edge.to === id.id &&
    edge.evidence.source === 'pg_rewrite/pg_depend' && edge.confidence === 'catalog-confirmed'));
  if (scenario === 'rollback') {
    assert.equal(report.passed, true);
    assert.ok(find(migrated, 'sales', 'reference', 'column', 'orders'));
    assert.ok(report.dependencies.comparisons.migration.nodes.added.some(node => node.name === 'reference'));
    for (const kind of ['nodes', 'edges']) {
      for (const items of Object.values(report.dependencies.comparisons.rollback[kind])) assert.deepEqual(items, []);
    }
    assert.equal(report.rollback.schemaRestored, true);
    assert.equal(report.rollback.dataVerifiedByAssertions, false, 'Fixture deliberately omits rollback data assertions');
  } else {
    assert.equal(report.passed, false);
    const migration = report.steps.find(step => step.stage === 'migration');
    if (scenario === 'cascade-rehearsal') {
      assert.equal(migration.passed, true);
      assert.equal(report.criticalStaticFindings, true);
      assert.equal(report.risk.category, 'critical');
      assert.ok(!migrated.has(id.id));
      assert.ok(report.dependencies.predictionComparison.predictedAndChanged.includes(id.id));
    } else {
      assert.equal(migration.passed, false);
      assert.equal(migration.error.sqlState, scenario === 'restrict-rehearsal' ? '2BP01' : '22012');
      assert.ok(migrated.has(id.id));
    }
  }
}
console.log(JSON.stringify({ scenario, receipts }));

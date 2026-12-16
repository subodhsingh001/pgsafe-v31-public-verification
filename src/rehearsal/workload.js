import { setTimeout as delay } from 'node:timers/promises';
import { diagnostic, executeStatement, identifier, relation } from './sql.js';

export function queriesFor(mode, tables, custom) {
  if (mode === 'custom') return custom.statements.map(statement => statement.sql);
  const table = [...tables.values()][0];
  if (!table) throw new Error('Built-in workloads require a baseline table');
  const name = relation(table.schema, table.name);
  const read = 'SELECT 1 FROM ' + name + ' LIMIT 100';
  if (mode === 'read') return [read];
  const writable = table.columns.find(column => !column.generated && !column.identity);
  if (!writable) throw new Error('Built-in write workloads require a writable baseline column');
  const column = identifier(writable.column);
  const write = 'UPDATE ' + name + ' SET ' + column + '=' + column +
    ' WHERE ctid=(SELECT ctid FROM ' + name + ' ORDER BY ctid LIMIT 1 FOR UPDATE SKIP LOCKED)';
  return mode === 'write' ? [write] : [read, write];
}

export function summarizeLatency(values) {
  if (!values.length) return null;
  const ordered = [...values].sort((a, b) => a - b);
  const percentile = p => ordered[Math.ceil(p * ordered.length) - 1];
  const round = value => Math.round(value * 100) / 100;
  return {
    average: round(ordered.reduce((sum, value) => sum + value, 0) / ordered.length),
    min: round(ordered[0]), max: round(ordered.at(-1)),
    p50: round(percentile(.5)), p95: round(percentile(.95)), p99: round(percentile(.99))
  };
}

export async function runWorkload(clients, queries, config, signal, { duration, finished = () => false } = {}) {
  const started = performance.now();
  const end = started + (duration ?? config.workloadMs);
  const results = await Promise.all(clients.map(async (client, index) => {
    const latencies = [];
    const failures = {};
    let count = 0;
    while (!signal.aborted && !finished() && performance.now() < end && count < 512) {
      const start = performance.now();
      try {
        await executeStatement(client, queries[(config.seed + index + count) % queries.length]);
        latencies.push(performance.now() - start);
      } catch (error) {
        const { kind } = signal.aborted ? { kind: 'cancelled' } : diagnostic(error);
        failures[kind] = (failures[kind] ?? 0) + 1;
        if (kind === 'session-error' || kind === 'output-limit') break;
      }
      count++;
      if (!finished()) await delay(5, undefined, { signal }).catch(error => { if (!signal.aborted) throw error; });
    }
    return { latencies, failures, capped: count === 512 };
  }));
  const latencies = results.flatMap(result => result.latencies);
  const failures = {};
  for (const result of results) {
    for (const [kind, count] of Object.entries(result.failures)) failures[kind] = (failures[kind] ?? 0) + count;
  }
  const failed = Object.values(failures).reduce((sum, count) => sum + count, 0);
  const elapsed = performance.now() - started;
  return {
    durationMs: Math.round(elapsed), successful: latencies.length, failed, failures,
    timeouts: (failures['statement-timeout'] ?? 0) + (failures['lock-timeout'] ?? 0),
    qps: elapsed > 0 ? Math.round((failed + latencies.length) * 100000 / elapsed) / 100 : 0,
    latencyMs: summarizeLatency(latencies), capped: results.some(result => result.capped)
  };
}

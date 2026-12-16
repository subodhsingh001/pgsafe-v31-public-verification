export const limits = Object.freeze({ nodes: 12_000, edges: 60_000, depth: 20, visits: 60_000, results: 2000 });

export const objectId = ({ kind, schema = '', parent = '', name, signature = '' }) =>
  createHash('sha256').update(JSON.stringify([kind, schema, parent, name, signature])).digest('hex');

export function createGraph(source) {
  const nodes = new Map();
  const edges = new Map();
  const coverage = { truncated: false, limitations: [
    'Dynamic SQL, arbitrary procedural bodies and application dependencies are outside graph coverage.',
    'Unsupported, excluded and system objects can have additional dependencies.'
  ] };
  return {
    nodes,
    add(node) {
      const id = objectId(node);
      if (nodes.has(id)) return id;
      if (nodes.size >= limits.nodes) { coverage.truncated = true; return undefined; }
      const scrubbed = Object.fromEntries(Object.entries(node).map(([key, value]) => [key,
        typeof value === 'string' ? safeText(value) : value]));
      if (scrubbed.location) scrubbed.location = { ...scrubbed.location, file: safeText(scrubbed.location.file) };
      nodes.set(id, { ...scrubbed, id });
      return id;
    },
    link(from, to, relationship, confidence, evidence) {
      if (!from || !to || from === to || !nodes.has(from) || !nodes.has(to)) return;
      const key = JSON.stringify([from, to, relationship, confidence, evidence.source, evidence.code]);
      if (edges.has(key)) return;
      if (edges.size >= limits.edges) { coverage.truncated = true; return; }
      edges.set(key, { from, to, relationship, confidence, evidence });
    },
    truncate() { coverage.truncated = true; },
    note(message) { if (!coverage.limitations.includes(message)) coverage.limitations.push(message); },
    finish() { return { schemaVersion: 1, source, coverage, nodes: [...nodes.values()], edges: [...edges.values()] }; }
  };
}

export function adjacency(graph, reverse = true) {
  const index = new Map();
  for (const edge of graph.edges) {
    const key = reverse ? edge.to : edge.from;
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(edge);
  }
  return index;
}

export function boundedWalk(index, seed, { depth = 6, reverse = true, budget = { remaining: limits.visits },
  maximum = limits.results, signal } = {}) {
  if (!Number.isInteger(depth) || depth < 1 || depth > limits.depth) throw new Error('Depth must be an integer from 1 to 20.');
  const visited = new Set(seed);
  const queue = seed.map(id => ({ id, depth: 0 }));
  const reached = [];
  let truncated = false;
  for (let cursor = 0; cursor < queue.length; cursor++) {
    signal?.throwIfAborted();
    const current = queue[cursor];
    for (const edge of index.get(current.id) ?? []) {
      if (budget.remaining-- <= 0) return { reached, truncated: true };
      const id = reverse ? edge.from : edge.to;
      if (visited.has(id)) continue;
      if (current.depth >= depth) { truncated = true; continue; }
      if (reached.length >= maximum) return { reached, truncated: true };
      visited.add(id);
      const record = { id, depth: current.depth + 1, via: current.id, edge };
      queue.push(record);
      reached.push(record);
    }
  }
  return { reached, truncated };
}

export function compareGraphs(before, after) {
  const map = graph => new Map(graph.nodes.map(node => [node.id, node]));
  const edgeKey = ({ from, to, relationship, evidence }) => JSON.stringify([from, to, relationship, evidence.source, evidence.code]);
  const edgeMap = graph => new Map(graph.edges.map(edge => [edgeKey(edge), edge]));
  const changes = (left, right, modified) => {
    const result = { added: [], removed: [], modified: [] };
    for (const [id, item] of left) {
      if (!right.has(id)) result.removed.push(item);
      else if (modified?.(item, right.get(id))) result.modified.push(right.get(id));
    }
    for (const [id, item] of right) if (!left.has(id)) result.added.push(item);
    return result;
  };
  return {
    nodes: changes(map(before), map(after), (left, right) => left.fingerprint !== right.fingerprint),
    edges: changes(edgeMap(before), edgeMap(after)),
    incomplete: before.coverage.truncated || after.coverage.truncated
  };
}
import { createHash } from 'node:crypto';
import { safeText } from '../rehearsal/report.js';

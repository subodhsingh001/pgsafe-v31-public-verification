import { adjacency, boundedWalk } from './graph.js';
import { safeText } from '../rehearsal/report.js';

export function filterGraph(graph, { schema, kind, search, depth } = {}) {
  const searchText = search?.toLowerCase();
  const matches = graph.nodes.filter(node => (!schema || node.schema === schema) &&
    (!kind || node.kind === kind) && (!searchText || [node.schema, node.parent, node.name].join('.').toLowerCase().includes(searchText)));
  const ids = new Set(matches.map(node => node.id));
  let truncated = false;
  if (depth && (schema || kind || search)) {
    const result = boundedWalk(adjacency(graph), [...ids], { depth });
    for (const { id } of result.reached) ids.add(id);
    truncated = result.truncated;
  }
  return { ...graph, coverage: { ...graph.coverage, ...(truncated && { truncated: true }) },
    nodes: graph.nodes.filter(node => ids.has(node.id)), edges: graph.edges.filter(edge => ids.has(edge.from) && ids.has(edge.to)) };
}

export const displayName = ({ schema, parent, name, signature }) =>
  [schema, parent, name].filter(Boolean).join('.') + (signature ? '(' + signature + ')' : '');
const escape = value => String(value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
const visible = value => escape(safeText(value));

function svg(graph, analysis) {
  const classes = new Map();
  for (const entry of analysis ?? []) {
    for (const target of entry.targets ?? []) classes.set(target, 'target');
    for (const item of entry.affected) {
      if (!classes.has(item.id) || (classes.get(item.id) === 'indirect' && item.depth === 1)) classes.set(item.id, item.depth === 1 ? 'direct' : 'indirect');
    }
  }
  const nodes = [...graph.nodes.filter(node => classes.has(node.id)), ...graph.nodes.filter(node => !classes.has(node.id))].slice(0, 180);
  const positions = new Map(nodes.map((node, i) => [node.id, [16 + (i % 4) * 224, 36 + Math.floor(i / 4) * 54]]));
  const height = 44 + Math.ceil(nodes.length / 4) * 54;
  const links = [];
  for (const edge of graph.edges) {
    const a = positions.get(edge.from), b = positions.get(edge.to);
    if (a && b && links.length < 500) links.push('<path d="M' + (a[0] + 105) + ' ' + (a[1] + 18) + ' L' + (b[0] + 105) + ' ' + (b[1] + 18) + '"/>');
  }
  const labels = nodes.map(node => {
    const [x, y] = positions.get(node.id);
    const label = displayName(node);
    const fill = ({ target: '#ffdada', direct: '#ffebbd', indirect: '#d7e7ff' })[classes.get(node.id)] ?? '#f1f5f9';
    return '<g><title>' + visible(label) + '</title><rect x="' + x + '" y="' + y + '" width="210" height="36" rx="4" fill="' + fill +
      '" stroke="#64748b"/><text x="' + (x + 6) + '" y="' + (y + 22) + '">' + visible(label.length > 29 ? label.slice(0, 28) + '…' : label) + '</text></g>';
  });
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 912 ' + height +
    '" role="img" aria-label="Dependency diagram"><rect width="912" height="' + height +
    '" fill="#fff"/><text x="16" y="22" font-family="sans-serif" fill="#13233c">' + nodes.length + ' of ' + graph.nodes.length +
    ' objects · ' + links.length + ' of ' + graph.edges.length + ' links</text><g fill="none" stroke="#64748b" opacity=".65">' + links.join('') +
    '</g><g font-family="sans-serif" font-size="12" fill="#13233c">' + labels.join('') + '</g></svg>';
}

export function renderDependencyReport(report, format = 'text') {
  const complete = report.graph ?? report;
  if (format === 'json') return JSON.stringify(report, null, 2);
  const view = report.view && new Set(report.view.nodeIds);
  const graph = view ? { ...complete,
    nodes: complete.nodes.filter(node => view.has(node.id)), edges: complete.edges.filter(edge => view.has(edge.from) && view.has(edge.to)) } : complete;
  if (format === 'svg') return svg(graph, report.analysis);
  const nodes = new Map(complete.nodes.map(node => [node.id, node]));
  const label = id => displayName(nodes.get(id) ?? { name: 'Object outside filter' });
  const summary = graph.source.mode + ' · ' + graph.nodes.length + ' objects · ' + graph.edges.length + ' dependencies';
  const lines = [summary, ...(graph.coverage.truncated || report.truncated || report.view?.truncated ? ['Results are bounded. Some evidence was omitted.'] : [])];
  for (const item of report.analysis ?? []) {
    lines.push(item.operation + ' · ' + (item.location.line) + ':' + item.location.column + ' · ' + item.resolution +
      (item.behavior ? ' · ' + item.behavior.replace(/^DROP_/, '') : '') +
      (item.targets?.length ? ' · ' + item.targets.map(label).join(', ') : ''), ...item.affected.filter(affected => !view || view.has(affected.id)).map(affected => '  ' +
      label(affected.id) + ' · ' + affected.reachability + ' · ' + affected.impact + ' · ' + affected.edge.evidence.source));
  }
  if (!report.analysis) {
    for (const node of graph.nodes.slice(0, 100)) lines.push(node.kind + ' · ' + displayName(node));
    if (graph.nodes.length > 100) lines.push('Object list limited to 100 entries. Use JSON or filters for additional objects.');
  }
  for (const finding of report.findings ?? []) lines.push(finding.ruleId + ' · ' + finding.severity + ' · line ' + finding.line);
  if (report.comparison) {
    const change = report.comparison;
    lines.push('Schema comparison · ' + change.nodes.added.length + ' added · ' + change.nodes.removed.length + ' removed · ' +
      change.nodes.modified.length + ' modified');
  }
  lines.push(...graph.coverage.limitations, ...(report.review ?? []));
  if (format === 'text') return lines.map(safeText).join('\n');
  if (format !== 'html') throw new Error('Unsupported dependency report format.');
  const linkList = graph.edges.slice(0, 1000).map(edge => '<li>' + visible(label(edge.from) + ' → ' + label(edge.to) +
    ' · ' + edge.relationship + ' · ' + edge.confidence + ' · ' + edge.evidence.source) + '</li>').join('');
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'"><title>PGSAFE dependency report</title>' +
    '<style>body{font:1rem/1.55 system-ui;margin:2rem auto;padding:0 1rem;max-width:72rem;color:#162539}svg{width:100%}li{overflow-wrap:anywhere}</style>' +
    '</head><body><main><h1>PGSAFE dependency report</h1>' + svg(graph, report.analysis) + '<ul>' +
    lines.map(line => '<li>' + visible(line) + '</li>').join('') + '</ul><details><summary>Dependency evidence (up to 1,000 links)</summary><ul>' +
    linkList + '</ul></details></main></body></html>';
}

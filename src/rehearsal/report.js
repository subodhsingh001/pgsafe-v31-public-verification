export function safeText(value) {
  return String(value ?? '').replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')
    .replace(/\b(?:postgres(?:ql)?|https?):\/\/[^\s"'<>]+/gi, '[redacted-url]')
    .replace(/\b(?:password|passwd|secret|token|api[_-]?key)\s*[=:]\s*(?:'(?:[^']|'')*'|"(?:[^"]|"")*"|[^\s,;]+)/gi, '[redacted-credential]')
    .replace(/\b(?:gh[pousr]_[a-z0-9]+|sk-[a-z0-9_-]{12,})\b/gi, '[redacted-token]')
    .slice(0, 1024);
}

export function assess(report, config) {
  const category = ['low', 'moderate', 'high', 'critical'];
  let level = 0;
  let thresholdExceeded = false;
  const reasons = [];
  const add = (rank, reason) => { level = Math.max(level, rank); reasons.push(reason); };
  if (report.staticFindingCount) add(1, 'Static analysis reported configured findings.');
  if (report.criticalStaticFindings) add(3, 'Static analysis reported an error.');
  if (report.locks?.maxBlockedSessions) add(2, 'Lock samples contain blocked sessions.');
  if (report.locks?.locks.some(lock => lock.mode === 'AccessExclusiveLock')) add(1, 'Sampling observed an ACCESS EXCLUSIVE lock.');
  if (report.locks?.truncated) add(1, 'Lock evidence reached a reporting limit.');
  if (report.schema.migration?.invalidObjects.length) add(2, 'The migrated schema contains invalid indexes or unvalidated constraints.');
  for (const [phase, metrics] of Object.entries(report.workload)) {
    if (metrics.failed) add(2, 'Workload queries failed in the ' + phase + ' phase.');
    if (metrics.capped) add(1, 'The workload query cap was reached in the ' + phase + ' phase.');
    if (config.maxP95Ms !== undefined && (metrics.latencyMs == null || metrics.latencyMs.p95 > config.maxP95Ms)) {
      thresholdExceeded = true;
      add(2, 'P95 evidence is absent or exceeds the threshold in the ' + phase + ' phase.');
    }
    if (config.maxWorkloadErrors !== undefined && metrics.failed > config.maxWorkloadErrors) {
      thresholdExceeded = true;
      add(2, 'Workload error threshold exceeded in the ' + phase + ' phase.');
    }
  }
  if (report.status !== 'completed') add(2, 'Rehearsal execution or verification did not complete successfully.');
  const inconclusive = report.status !== 'completed' && !report.steps.some(step => !step.passed) && !report.partialExecution && level < 3;
  return {
    category: inconclusive ? 'inconclusive' : category[level],
    thresholdExceeded,
    reasons,
    recommendations: level >= 2 ? ['Review failed stages, static findings and observed blocking before deployment.'] :
      ['Review this evidence against production schema, data volume and workload.']
  };
}

const escape = value => String(value).replace(/[&<>"']/g, character => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]
));

export function renderReport(report, format) {
  // Catalog identifiers are controlled by submitted SQL, so sanitize string values on serialization.
  const json = JSON.stringify(report, (_key, value) => typeof value === 'string' ? safeText(value) : value, 2);
  if (format === 'json') return json;
  if (format === 'html') return renderHtml(report, json);
  return [
    'PGSAFE rehearsal ' + report.simulationId + ' · PostgreSQL ' + report.postgresVersion,
    report.status + ' · risk: ' + report.risk.category,
    ...report.steps.map(step => step.stage + ' ' + safeText(step.file) + ' ' + (step.passed ? 'passed' : 'failed (' + (step.error?.sqlState ?? step.error?.kind) + ')') + ' ' + step.durationMs + ' ms'),
    ...Object.entries(report.workload).map(([phase, metrics]) => phase + ' workload: ' + metrics.successful + ' succeeded, ' + metrics.failed + ' failed, P95 ' + (metrics.latencyMs?.p95 ?? 'unavailable') + ' ms'),
    ...Object.entries(report.schema).map(([phase, result]) => phase + ' schema: ' + result.changes.length + ' changes, ' + result.invalidObjects.length + ' invalid objects'),
    ...(report.locks ? ['Lock sampling: ' + report.locks.samples + ' polls, ' + report.locks.maxBlockedSessions + ' maximum blocked sessions'] : []),
    ...(report.rollback ? ['Rollback: ' + report.rollback.status] : []),
    ...(report.dependencies ? Object.entries(report.dependencies.snapshots).map(([phase, graph]) =>
      phase + ' dependencies: ' + graph.nodes.length + ' objects, ' + graph.edges.length + ' relationships') : []),
    ...(report.failure ? [safeText(report.failure.message ?? report.failure.stage + ' ' + report.failure.kind)] : []),
    ...(report.cleanupError ? [safeText(report.cleanupError)] : []),
    ...report.risk.reasons,
    ...report.limitations
  ].join('\n');
}

function renderHtml(report, json) {
  const text = value => escape(safeText(value));
  const list = values => '<ul>' + values.map(value => '<li>' + text(value) + '</li>').join('') + '</ul>';
  const table = (caption, columns, rows) => '<div class="scroll"><table><caption>' + text(caption) +
    '</caption><thead><tr>' + columns.map(value => '<th scope="col">' + text(value) + '</th>').join('') +
    '</tr></thead><tbody>' + rows.map(row => '<tr>' + row.map((value, index) =>
      index === 0 ? '<th scope="row">' + text(value) + '</th>' : '<td>' + text(value) + '</td>').join('') +
      '</tr>').join('') + '</tbody></table></div>';
  const workload = Object.entries(report.workload).map(([phase, metrics]) => [
    phase, metrics.successful, metrics.failed, metrics.qps, metrics.latencyMs?.p95 ?? '—'
  ]);
  const stages = report.steps.map(step => [
    step.stage, step.file, step.passed ? 'Passed' : step.error?.sqlState ?? step.error?.kind ?? 'Failed', step.durationMs
  ]);
  const schema = Object.entries(report.schema).map(([phase, result]) => [
    phase, result.changeCount, result.invalidObjectCount
  ]);
  return '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">' +
    '<title>PGSAFE rehearsal report</title><style>' +
    'body{font:1rem/1.55 system-ui;max-width:70rem;margin:auto;padding:1.5rem;color:#192431;background:#f9fafb}' +
    'h1,h2{line-height:1.2}section{background:white;border:1px solid #bbc7d3;border-radius:.4rem;margin:1rem 0;padding:1rem}' +
    '.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%}caption{text-align:left;font-weight:600}' +
    'th,td{text-align:left;padding:.4rem;border-bottom:1px solid #bbc7d3}' +
    'pre{white-space:pre-wrap;overflow-wrap:anywhere}summary{cursor:pointer;font-weight:600}' +
    '</style></head><body><main><h1>PGSAFE rehearsal report</h1><p>PostgreSQL ' +
    text(report.serverVersion ?? report.postgresVersion) + ' · ' + text(report.simulationId) + '</p>' +
    '<section><h2>Assessment</h2><p><strong>' + text(report.passed ? 'Gate passed' : 'Gate blocked') + '</strong> · ' +
    text(report.status) + ' · ' + text(report.risk.category) + '</p>' +
    list([...report.risk.reasons, ...report.risk.recommendations]) +
    (report.failure ? '<p>' + text(report.failure.message ?? report.failure.kind) + '</p>' : '') + '</section>' +
    (stages.length ? '<section><h2>Execution</h2>' + table('SQL stages', ['Stage', 'File', 'Result', 'Duration (ms)'], stages) + '</section>' : '') +
    (workload.length ? '<section><h2>Workload</h2>' + table('Query measurements', ['Phase', 'Successful', 'Failed', 'QPS', 'P95 (ms)'], workload) + '</section>' : '') +
    (report.locks ? '<section><h2>Observed locks</h2><p>' + text(report.locks.samples) + ' samples · ' +
      text(report.locks.maxBlockedSessions) + ' maximum blocked sessions · ' +
      text(report.locks.maxObservedBlockingMs) + ' ms estimated longest sampled wait</p></section>' : '') +
    (schema.length ? '<section><h2>Schema comparison</h2>' + table('Compared with baseline', ['Phase', 'Changes', 'Invalid objects'], schema) + '</section>' : '') +
    (report.rollback ? '<section><h2>Rollback</h2><p>' + text(report.rollback.status) + '</p></section>' : '') +
    (report.dependencies ? '<section><h2>Dependency comparison</h2>' +
      table('Compared with baseline', ['Phase', 'Added', 'Removed', 'Modified'],
        Object.entries(report.dependencies.comparisons).map(([phase, change]) =>
          [phase, change.nodes.added.length, change.nodes.removed.length, change.nodes.modified.length])) +
      list(report.dependencies.limitations) + '</section>' : '') +
    '<section><h2>Limitations</h2>' + list(report.limitations ?? []) + '</section>' +
    '<details><summary>Full report data</summary><pre>' + escape(json) + '</pre></details></main></body></html>';
}

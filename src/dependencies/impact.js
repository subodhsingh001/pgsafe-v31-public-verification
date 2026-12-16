import { analyzeFiles } from '../analysis.js';
import { getPreset } from '../presets.js';
import { adjacency, boundedWalk, limits } from './graph.js';
import { candidates, constraintKinds, qualified, relation, relationKinds, sqlStatements, strings, typeKinds } from './offline.js';
import { safeText } from '../rehearsal/report.js';

const tableKinds = relationKinds.slice(0, 3);
const dropKinds = {
  OBJECT_TABLE: tableKinds, OBJECT_SCHEMA: ['schema'], OBJECT_TYPE: typeKinds,
  OBJECT_DOMAIN: ['domain'], OBJECT_INDEX: ['index'], OBJECT_VIEW: ['view'],
  OBJECT_MATVIEW: ['materialized-view'], OBJECT_SEQUENCE: ['sequence']
};
const tableOperations = {
  AT_DropColumn: ['drop-column', ['column']],
  AT_AlterColumnType: ['alter-column-type', ['column']],
  AT_DropConstraint: ['drop-constraint', constraintKinds],
  AT_DropConstraintRecurse: ['drop-constraint', constraintKinds]
};
const cleanReference = value => Object.fromEntries(Object.entries(value ?? {}).filter(([, field]) => field !== undefined)
  .map(([key, field]) => [key, safeText(field)]));

function operations(stmt) {
  if (stmt.DropStmt) {
    const { removeType, objects, behavior, missing_ok } = stmt.DropStmt;
    const kinds = dropKinds[removeType];
    return kinds ? objects.map(item => {
      const names = strings(item.List?.items ?? item.TypeName?.names ?? [item]);
      return { operation: 'drop-' + removeType.slice(7).toLowerCase(), kinds, target: qualified(names), behavior, ifExists: !!missing_ok };
    }) : [{ operation: removeType, unsupported: true }];
  }
  if (stmt.RenameStmt) {
    const { renameType, relation: table, subname, newname } = stmt.RenameStmt;
    const target = relation(table);
    if (renameType === 'OBJECT_TABLE') return [{ operation: 'rename-table', kinds: tableKinds, target, renameTo: newname }];
    if (renameType === 'OBJECT_COLUMN') return [{ operation: 'rename-column', kinds: ['column'],
      target: { schema: target.schema, parent: target.name, name: subname }, renameTo: newname }];
    return [{ operation: renameType, unsupported: true }];
  }
  if (stmt.AlterTableStmt) {
    const table = relation(stmt.AlterTableStmt.relation);
    return stmt.AlterTableStmt.cmds.map(({ AlterTableCmd: cmd }) => {
      const descriptor = tableOperations[cmd.subtype];
      if (descriptor) return { operation: descriptor[0], kinds: descriptor[1], target: {
        schema: table.schema, parent: table.name, name: cmd.name
      }, behavior: cmd.behavior, ifExists: !!cmd.missing_ok };
      if (['AT_AttachPartition', 'AT_DetachPartition', 'AT_DetachPartitionFinalize'].includes(cmd.subtype)) {
        return { operation: cmd.subtype === 'AT_AttachPartition' ? 'attach-partition' : 'detach-partition',
          kinds: tableKinds, target: relation(cmd.def?.PartitionCmd?.name), related: table };
      }
      return { operation: cmd.subtype, unsupported: true };
    });
  }
  if (stmt.CreateStmt?.partbound) return (stmt.CreateStmt.inhRelations ?? []).map(({ RangeVar }) => ({
    operation: 'create-partition', kinds: tableKinds, target: relation(RangeVar), related: relation(stmt.CreateStmt.relation)
  }));
  return [{ operation: Object.keys(stmt)[0], unsupported: true }];
}

function classify(operation, edge) {
  if (edge.confidence !== 'catalog-confirmed') return 'review-inferred';
  if (!operation.operation.startsWith('drop-')) return 'review-dependent';
  if (['automatic', 'internal', 'contained', 'partition-primary', 'partition-secondary'].includes(edge.relationship)) return 'review-associated-object';
  if (edge.relationship === 'normal') return operation.behavior === 'DROP_CASCADE' ? 'review-cascade' : 'review-restrict';
  return 'review-dependent';
}

export async function migrationImpact(graph, sql, { file = 'migration.sql', depth = 6, postgresVersion, signal,
  resultLimit = limits.results, operationLimit = 500, includeFindings = true } = {}) {
  const index = adjacency(graph);
  const lookup = candidates(graph);
  const budget = { remaining: limits.visits };
  let remaining = resultLimit;
  const statements = await sqlStatements(sql, file, signal);
  const report = { schemaVersion: 1, graph, analysis: [], truncated: false, findings: [],
    review: ['Review identified dependents and resolve unknown targets with a representative schema.',
      'Check application usage and confirm CASCADE or RESTRICT behavior in a disposable rehearsal.',
      'Review rollback data assertions independently of schema restoration.'] };
  for (const { stmt, location } of statements) {
    signal?.throwIfAborted();
    for (const operation of operations(stmt)) {
      if (report.analysis.length >= operationLimit) { report.truncated = true; break; }
      const { kinds, target } = operation;
      if (operation.unsupported) {
        report.analysis.push({ operation: operation.operation, location, resolution: 'unsupported', affected: [] });
        continue;
      }
      const matching = lookup(kinds, target);
      const entry = { ...operation, target: cleanReference(target),
        ...(operation.related && { related: cleanReference(operation.related) }),
        ...(operation.renameTo && { renameTo: safeText(operation.renameTo) }),
        location, targets: matching.slice(0, 20).map(node => node.id),
        resolution: matching.length === 1 ? 'resolved' : matching.length > 1 ? 'ambiguous' : 'unknown', affected: [] };
      if (matching.length === 1) {
        const result = boundedWalk(index, entry.targets, { depth, maximum: remaining, budget, signal });
        entry.affected = result.reached.map(item => ({ ...item,
          reachability: item.depth === 1 ? 'direct' : 'transitive', impact: classify(operation, item.edge) }));
        remaining -= entry.affected.length;
        report.truncated ||= result.truncated;
      }
      report.analysis.push(entry);
    }
    if (report.analysis.length >= operationLimit) { report.truncated = true; break; }
  }
  signal?.throwIfAborted();
  const config = getPreset('recommended');
  if (includeFindings) report.findings = (await analyzeFiles([{ file, sql }], {
    ...config, postgresVersion: postgresVersion ?? graph.source.postgresVersion ?? config.postgresVersion
  })).map(({ ruleId, severity, line, column, file: label }) => ({ ruleId, severity, line, column, file: safeText(label) }));
  report.criticalStaticFindings = report.findings.some(finding => finding.severity === 'error');
  signal?.throwIfAborted();
  return report;
}

import { createHash } from 'node:crypto';
import { parseSqlFile } from '../parser.js';
import { validateContext } from '../generator-context.js';
import { createGraph, limits, objectId } from './graph.js';
import { safeText } from '../rehearsal/report.js';

export const relationKinds = ['table', 'partitioned-table', 'partition', 'view', 'materialized-view', 'sequence', 'composite-relation'];
export const typeKinds = ['type', 'domain', 'enum'];
export const constraintKinds = ['constraint', 'foreign-key'];
export const strings = items => Array.isArray(items) ? items.map(item => item.String?.sval).filter(value => typeof value === 'string') : [];
export const relation = value => ({ schema: value?.schemaname, name: value?.relname });
export const qualified = items => ({ schema: items.length === 2 ? items[0] : undefined, name: items.length <= 2 ? items.at(-1) : undefined });
const fingerprint = value => createHash('sha256').update(JSON.stringify(value, (key, item) =>
  key === 'location' ? undefined : item)).digest('hex');
export const sqlLimit = 1024 * 1024;

export async function sqlStatements(sql, file, signal) {
  signal?.throwIfAborted();
  if (typeof sql !== 'string' || Buffer.byteLength(sql) > sqlLimit) throw new Error('SQL exceeds the 1 MiB input limit.');
  let statements;
  try { statements = await parseSqlFile(sql, { details: true }); }
  catch { throw new Error('PostgreSQL syntax could not be parsed. Check the SQL and parser version.'); }
  let start = 0;
  let line = 1;
  return statements.map(({ stmt, offset }) => {
    for (let end = sql.indexOf('\n', start); end !== -1 && end < offset; end = sql.indexOf('\n', start)) {
      start = end + 1;
      line++;
    }
    return { stmt, location: { file: safeText(file), line, column: offset - start + 1 } };
  });
}

export function candidates(graph) {
  const names = new Map();
  const key = (kind, name, parent) => JSON.stringify([kind, name, parent ?? '']);
  for (const node of graph.nodes) {
    const id = key(node.kind, node.name, node.parent);
    if (!names.has(id)) names.set(id, []);
    names.get(id).push(node);
  }
  return (kinds, ref) => kinds.flatMap(kind => names.get(key(kind, safeText(ref.name), safeText(ref.parent))) ?? [])
    .filter(node => (!ref.schema || node.schema === safeText(ref.schema)) &&
      (ref.signature === undefined || (node.signature ?? '') === safeText(ref.signature)));
}

function descend(root, key, maximum = 80_000) {
  const found = [];
  const pending = [root];
  let count = 0;
  while (pending.length) {
    if (++count > maximum) return { found, truncated: true };
    const node = pending.pop();
    if (!node || typeof node !== 'object') continue;
    if (node[key]) found.push(node[key]);
    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') pending.push(value);
    }
  }
  return { found, truncated: false };
}

export function contextGraph(input) {
  const builder = createGraph({ mode: 'schema-context' });
  builder.note('Reviewed generator context supplies table and column names and types. Additional relationships require catalog or SQL evidence.');
  for (const [key, { columns }] of validateContext(input)) {
    const [schema, table] = JSON.parse(key);
    const namespace = builder.add({ kind: 'schema', schema, name: schema });
    const parent = builder.add({ kind: 'table', schema, name: table });
    const link = (from, to) => builder.link(from, to, 'contained', 'potential', { source: 'schema-context' });
    link(parent, namespace);
    for (const [name, type] of columns) link(builder.add({ kind: 'column', schema, parent: table, name, fingerprint: fingerprint(type) }), parent);
  }
  return builder.finish();
}

export async function offlineGraph(sql, { file = 'schema.sql', defaultSchema = 'public', signal } = {}) {
  const builder = createGraph({ mode: 'offline-sql' });
  builder.note('SQL is parsed, never executed. Incomplete DDL, search_path, procedural bodies and view binding may leave dependencies unresolved.');
  const pending = [];
  let unsupported = 0;
  let unresolved = 0;
  const add = (kind, ref, location, definition) => {
    const { schema = defaultSchema, name, parent, signature } = ref;
    if (!name) return;
    const namespace = builder.add({ kind: 'schema', schema, name: schema });
    if (kind === 'schema') return namespace;
    const id = builder.add({ kind, schema, name, ...(parent && { parent }), ...(signature !== undefined && { signature }),
      location, fingerprint: fingerprint(definition) });
    builder.link(id, namespace, 'contained', 'ast-inferred', { source: 'SQL namespace', location });
    return id;
  };
  const ref = (from, kinds, target, relationship, location, confidence = 'ast-inferred') => {
    if (!from || !target?.name) return;
    if (pending.length >= limits.edges) { builder.truncate(); return; }
    pending.push({ from, kinds, target, relationship, location, confidence });
  };
  const type = (from, value, location) => {
    const target = qualified(strings(value?.names));
    if (target.schema !== 'pg_catalog') ref(from, typeKinds, target, 'uses-type', location);
  };
  const column = (from, table, name, relationship, location, confidence) =>
    ref(from, ['column'], { schema: table.schema, parent: table.name, name }, relationship, location, confidence);
  function constraint(value, table, location, owner) {
    if (!value) return;
    const { conname, contype, pktable, fk_attrs, pk_attrs, keys } = value;
    const name = conname ?? '(unnamed at ' + location.line + ':' + location.column + '/' + (value.location ?? '?') + ')';
    const kind = contype === 'CONSTR_FOREIGN' ? 'foreign-key' : 'constraint';
    const id = add(kind, { ...table, parent: table.name, name }, location, value);
    ref(id, relationKinds, table, 'contained', location);
    for (const field of new Set([owner, ...strings(fk_attrs), ...strings(keys)].filter(Boolean))) {
      column(id, table, field, 'uses-column', location);
    }
    if (pktable) {
      const target = relation(pktable);
      ref(id, relationKinds, target, 'foreign-key-reference', location);
      for (const field of strings(pk_attrs)) column(id, target, field, 'foreign-key-reference', location);
    }
  }
  function tableColumn(value, table, location) {
    if (!value) return;
    const id = add('column', { ...table, parent: table.name, name: value.colname }, location, value);
    ref(id, relationKinds, table, 'contained', location);
    type(id, value.typeName, location);
    for (const item of value.constraints ?? []) constraint(item.Constraint, table, location, value.colname);
  }
  function inspect(node, location) {
    const typeName = qualified(strings(node.domainname ?? node.typeName ?? node.defnames));
    if (node.schemaname) add('schema', { name: node.schemaname, schema: node.schemaname }, location, node);
    else if (node.tableElts || node.partbound || node.inhRelations || node.partspec) {
      const table = relation(node.relation);
      const id = add(node.partbound ? 'partition' : node.partspec ? 'partitioned-table' : 'table', table, location, node);
      for (const parent of node.inhRelations ?? []) ref(id, relationKinds, relation(parent.RangeVar), 'inheritance', location);
      for (const item of node.tableElts ?? []) {
        tableColumn(item.ColumnDef, table, location);
        constraint(item.Constraint, table, location);
      }
    } else if (node.cmds) {
      const table = relation(node.relation);
      for (const item of node.cmds) {
        const command = item.AlterTableCmd;
        const def = command?.def;
        if (def?.ColumnDef && command.subtype === 'AT_AddColumn') tableColumn(def.ColumnDef, table, location);
        else if (def?.Constraint && command.subtype === 'AT_AddConstraint') constraint(def.Constraint, table, location);
        else if (def?.PartitionCmd && command.subtype === 'AT_AttachPartition') {
          ref(objectId({ kind: 'table', schema: def.PartitionCmd.name.schemaname ?? defaultSchema, name: def.PartitionCmd.name.relname }),
            relationKinds, table, 'partition', location, 'potential');
        } else unsupported++;
      }
    } else if (node.idxname) {
      const table = relation(node.relation);
      const id = add('index', { name: node.idxname, schema: table.schema }, location, node);
      ref(id, relationKinds, table, 'contained', location);
      for (const field of [...(node.indexParams ?? []), ...(node.indexIncludingParams ?? [])]) {
        column(id, table, field.IndexElem?.name, 'uses-column', location);
      }
    } else if (node.view || (node.into && node.objtype === 'OBJECT_MATVIEW')) {
      const id = add(node.view ? 'view' : 'materialized-view', relation(node.view ?? node.into.rel), location, node);
      const scan = descend(node.query, 'RangeVar');
      if (scan.truncated) builder.truncate();
      for (const entry of scan.found) ref(id, relationKinds, relation(entry), 'query-reference', location, 'potential');
      const columns = descend(node.query, 'ColumnRef');
      if (columns.truncated) builder.truncate();
      for (const item of columns.found) {
        const fields = strings(item.fields);
        if (!fields.length || item.fields.some(field => field.A_Star)) continue;
        const sources = fields.length === 1 ? scan.found : scan.found.filter(entry =>
          (entry.alias?.aliasname ?? entry.relname) === fields.at(-2) &&
          (fields.length < 3 || entry.schemaname === fields.at(-3)));
        if (sources.length === 1) column(id, relation(sources[0]), fields.at(-1), 'query-column-reference', location, 'potential');
      }
    } else if (node.funcname && !node.trigname) {
      const signature = (node.parameters ?? []).map(item => strings(item.FunctionParameter?.argType?.names).join('.')).join(', ');
      const id = add(node.is_procedure ? 'procedure' : 'function',
        { ...qualified(strings(node.funcname)), signature }, location, node);
      type(id, node.returnType, location);
      for (const item of node.parameters ?? []) type(id, item.FunctionParameter?.argType, location);
    } else if (node.trigname || node.policy_name) {
      const target = relation(node.relation ?? node.table);
      const id = add(node.trigname ? 'trigger' : 'policy', { ...target, name: node.trigname ?? node.policy_name, parent: target.name }, location, node);
      ref(id, relationKinds, target, 'contained', location);
      if (node.trigname) ref(id, ['function'], { ...qualified(strings(node.funcname)), signature: '' }, 'calls', location);
      else for (const { fields } of descend([node.qual, node.with_check], 'ColumnRef').found) {
        column(id, target, strings(fields).at(-1), 'expression-reference', location, 'potential');
      }
    } else if (node.sequence) {
      const id = add('sequence', relation(node.sequence), location, node);
      const owned = strings(node.options?.find(item => item.DefElem?.defname === 'owned_by')?.DefElem?.arg?.List?.items);
      if (owned.length > 1) column(id, qualified(owned.slice(0, -1)), owned.at(-1), 'owned-by', location);
    } else if (typeName.name) {
      const kind = node.domainname ? 'domain' : node.vals ? 'enum' : 'type';
      const id = add(kind, typeName, location, node);
      if (node.domainname) type(id, node.typeName, location);
    } else unsupported++;
  }
  const supported = new Set(['CreateSchemaStmt','CreateStmt','AlterTableStmt','IndexStmt','ViewStmt',
    'CreateTableAsStmt','CreateFunctionStmt','CreateTrigStmt','CreatePolicyStmt','CreateSeqStmt',
    'CreateEnumStmt','CreateDomainStmt','DefineStmt','CompositeTypeStmt','CreateRangeStmt']);
  for (const { stmt, location } of await sqlStatements(sql, file, signal)) {
    signal?.throwIfAborted();
    const [tag, node] = Object.entries(stmt)[0];
    if (!supported.has(tag)) { unsupported++; continue; }
    if (tag === 'CreateStmt') node.tableElts ??= [];
    if (tag === 'CompositeTypeStmt') add('type', relation(node.typevar), location, node);
    else if (tag === 'CreateRangeStmt') add('type', qualified(strings(node.typeName)), location, node);
    else if (tag === 'DefineStmt' && node.kind !== 'OBJECT_TYPE') unsupported++;
    else inspect(node, location);
    for (const item of node.schemaElts ?? []) {
      const [child, definition] = Object.entries(item)[0];
      if (supported.has(child)) inspect(definition, location);
      else unsupported++;
    }
  }
  const lookup = candidates(builder.finish());
  for (const { from, kinds, target, relationship, location, confidence } of pending) {
    signal?.throwIfAborted();
    const matches = lookup(kinds, target);
    if (matches.length === 1) builder.link(from, matches[0].id, relationship, confidence, { source: 'PostgreSQL AST', location });
    else unresolved++;
  }
  if (unsupported) builder.note(unsupported + ' statement(s) or clauses have no offline model.');
  if (unresolved) builder.note(unresolved + ' reference(s) could not be bound uniquely from this SQL.');
  return builder.finish();
}

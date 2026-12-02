import { createHash } from 'node:crypto';
import { diagnostic, identifier, relation } from './sql.js';

const metadataSql = "SELECT n.nspname AS schema,c.relname AS name, c.oid::text AS id, a.attname AS column,a.attnotnull AS required,a.atthasdef AS defaulted,a.attidentity AS identity,a.attgenerated AS generated,t.typname AS type,tn.nspname AS type_schema,t.typtype AS kind,a.atttypmod AS modifier, ARRAY(SELECT enumlabel::text FROM pg_enum WHERE enumtypid=t.oid ORDER BY enumsortorder) AS labels FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid JOIN pg_type t ON t.oid=a.atttypid JOIN pg_namespace tn ON tn.oid=t.typnamespace WHERE c.relkind='r' AND NOT c.relispartition AND n.nspname NOT IN ('information_schema','pg_catalog') AND left(n.nspname,3)<>'pg_' AND a.attnum>0 AND NOT a.attisdropped ORDER BY n.nspname,c.relname,a.attnum LIMIT 1001";
const foreignKeysSql = "SELECT conrelid::text AS child,confrelid::text AS parent, ARRAY(SELECT a.attname::text FROM unnest(conkey) WITH ORDINALITY k(num,ord) JOIN pg_attribute a ON a.attrelid=conrelid AND a.attnum=k.num ORDER BY k.ord) AS columns, ARRAY(SELECT a.attname::text FROM unnest(confkey) WITH ORDINALITY k(num,ord) JOIN pg_attribute a ON a.attrelid=confrelid AND a.attnum=k.num ORDER BY k.ord) AS references FROM pg_constraint WHERE contype='f' AND conrelid=ANY($1::oid[]) LIMIT 201";

export async function discoverTables(client) {
  const { rows } = await client.query(metadataSql);
  if (rows.length > 1000) throw new Error('Table discovery exceeds 1000 columns');
  const tables = new Map();
  for (const column of rows) {
    if (!tables.has(column.id)) tables.set(column.id, { id: column.id, schema: column.schema, name: column.name, columns: [] });
    tables.get(column.id).columns.push(column);
  }
  if (tables.size > 100) throw new Error('Table discovery exceeds 100 tables');
  return tables;
}

function dataExpression(column, seed, params) {
  const value = '(g.i::bigint+' + seed + ')';
  if (column.kind === 'e') {
    params.push(column.labels);
    return '(($' + params.length + '::text[])[' + value + ' % ' + column.labels.length + ' + 1])';
  }
  switch (column.type) {
    case 'int2': return '(g.i-32768)';
    case 'int4':
    case 'int8': return value;
    case 'numeric': {
      const precision = column.modifier < 0 ? 15 : (column.modifier - 4) >> 16;
      const rawScale = column.modifier < 0 ? 0 : (column.modifier - 4) & 2047;
      const scale = rawScale >= 1024 ? rawScale - 2048 : rawScale;
      return '(mod(' + value + ',power(10::numeric,' + Math.min(precision, 15) + '))*power(10::numeric,' + (-scale) + '))';
    }
    case 'text':
    case 'varchar': return column.modifier < 0 ? value + '::text' : 'substring(reverse(' + value + '::text),1,' + (column.modifier - 4) + ')';
    case 'bool': return '(' + value + '%2=0)';
    case 'uuid': return "md5('pgsafe-'||" + value + ')::uuid';
    case 'date': return "date '2000-01-01'+(" + value + '%36525)::int';
    case 'timestamp':
    case 'timestamptz': return "timestamp with time zone '2000-01-01 UTC'+" + value + "*interval '1 second'";
    case 'json': return "json_build_object('synthetic', " + value + ')';
    case 'jsonb': return "jsonb_build_object('synthetic', " + value + ')';
    default: throw new Error('Unsupported synthetic column type ' + column.type);
  }
}

export async function seedTables(client, tables, config, signal) {
  const counts = new Map([...tables.values()].map(table => [
    table.id, config.rowsByTable[table.schema + '.' + table.name] ?? config.rows
  ]));
  const names = new Set([...tables.values()].map(table => table.schema + '.' + table.name));
  if (Object.keys(config.rowsByTable).some(name => !names.has(name))) throw new Error('Unknown or unsupported rowsByTable relation');
  if ([...counts.values()].reduce((sum, count) => sum + count, 0) > 50_000) throw new Error('Synthetic generation exceeds 50000 total rows');
  if (![...counts.values()].some(Boolean)) throw new Error('Synthetic generation requires a supported baseline table');
  const { rows: keys } = await client.query(foreignKeysSql, [[...tables.keys()]]);
  if (keys.length > 200) throw new Error('Synthetic generation exceeds 200 foreign keys');
  const pending = new Set([...counts].filter(([, count]) => count).map(([id]) => id));
  const order = [];
  while (pending.size) {
    const available = [...pending].filter(id => !keys.some(key => key.child === id && pending.has(key.parent)));
    if (!available.length) throw new Error('Cyclic foreign keys prevent synthetic generation');
    for (const id of available) { pending.delete(id); order.push(id); }
  }
  const summary = [];
  for (const id of order) {
    const table = tables.get(id);
    const name = relation(table.schema, table.name);
    const count = counts.get(id);
    const joins = [];
    const mappings = new Map();
    const params = [1, 1];
    for (const key of keys.filter(key => key.child === id)) {
      const parent = tables.get(key.parent);
      if (!parent) throw new Error('Unsupported synthetic foreign-key target');
      const columnNames = key.references.map(identifier).join(',');
      const parentName = relation(parent.schema, parent.name);
      const { rows: [size] } = await client.query('SELECT count(*)::int AS count FROM (SELECT 1 FROM ' + parentName + ' LIMIT 50001) AS p');
      if (!size.count || size.count > 50_000) throw new Error('Synthetic foreign-key target must contain between 1 and 50000 rows');
      const alias = 'p' + joins.length;
      const keys = key.references.map((value, index) => identifier(value) + ' AS v' + index);
      joins.push(' JOIN (SELECT ' + keys.join(',') + ', row_number() OVER (ORDER BY ' + columnNames + ') AS r FROM ' + parentName +
        ') ' + alias + ' ON ' + alias + '.r=(g.i-1)%' + size.count + '+1');
      key.columns.forEach((column, index) => {
        if (mappings.has(column)) throw new Error('Overlapping foreign keys are unsupported for synthetic generation');
        mappings.set(column, alias + '.v' + index);
      });
    }
    const columns = table.columns.filter(column => mappings.has(column.column) || !(column.identity || column.generated || column.defaulted));
    if (columns.some(column => column.generated || column.identity === 'a')) throw new Error('Generated foreign-key columns cannot be synthesized');
    const expressions = columns.map(column => {
      if (mappings.has(column.column)) return mappings.get(column.column);
      const seed = createHash('sha256').update(JSON.stringify([config.seed, table.schema, table.name, column.column])).digest().readUInt32BE() % 1_000_000;
      if (column.type === 'int2' && count > 32767) throw new Error('Smallint synthetic generation supports up to 32767 rows per table');
      let expression = dataExpression(column, seed, params);
      if (column.kind === 'e') {
        expression += '::' + relation(column.type_schema, column.type);
      }
      return column.required ? expression : 'CASE WHEN (g.i+' + seed + ')%17=0 THEN NULL ELSE ' + expression + ' END';
    });
    const record = { table: table.schema + '.' + table.name, requested: count, inserted: 0 };
    summary.push(record);
    try {
      for (let start = 1; start <= count; start += 500) {
        signal.throwIfAborted();
        const end = Math.min(start + 499, count);
        if (!columns.length) {
          const result = await client.query('INSERT INTO ' + name + ' SELECT FROM generate_series($1::int,$2::int)', [start, end]);
          record.inserted += result.rowCount;
        } else {
          params[0] = start;
          params[1] = end;
          const result = await client.query('INSERT INTO ' + name + ' (' + columns.map(column => identifier(column.column)).join(',') +
            ') SELECT ' + expressions.join(',') + ' FROM generate_series($1::int,$2::int) AS g(i)' + joins.join(''), params);
          record.inserted += result.rowCount;
        }
      }
      if (record.inserted !== count) throw new Error('A trigger suppressed synthetic inserts');
    } catch (error) {
      signal.throwIfAborted();
      record.error = diagnostic(error);
      return { passed: false, tables: summary };
    }
  }
  return { passed: true, tables: summary };
}

function awaitableEnumName(column) {
  return relation(column.type_schema, column.type);
}

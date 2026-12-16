import { createGraph, limits } from './graph.js';

const objects = `
WITH ns AS (
  SELECT oid, nspname FROM pg_namespace
  WHERE nspname NOT IN ('pg_catalog', 'information_schema') AND left(nspname, 3) <> 'pg_'
), rel AS (
  SELECT c.*, n.nspname AS schema FROM pg_class c JOIN ns n ON n.oid = c.relnamespace
  WHERE relkind IN ('r','p','f','v','m','i','I','S','c')
), objects AS (
  SELECT 'pg_namespace'::regclass::oid AS classid, oid AS objid, 0 AS subid, 'schema' AS kind,
    nspname::text AS schema, ''::text AS parent, nspname::text AS name, ''::text AS signature, ''::text AS fingerprint
  FROM ns
  UNION ALL
  SELECT 'pg_class'::regclass, c.oid, 0,
    CASE WHEN c.relkind IN ('i','I') THEN 'index' WHEN c.relispartition THEN 'partition'
      WHEN c.relkind = 'p' THEN 'partitioned-table' WHEN c.relkind = 'v' THEN 'view'
      WHEN c.relkind = 'm' THEN 'materialized-view' WHEN c.relkind = 'S' THEN 'sequence'
      WHEN c.relkind = 'c' THEN 'composite-relation' ELSE 'table' END,
    c.schema, '', c.relname, '',
    md5(concat_ws('|',c.relkind,c.relrowsecurity,c.relforcerowsecurity,
      pg_get_expr(c.relpartbound,c.oid),p.partstrat, p.partattrs,
      CASE WHEN c.relkind IN ('v','m') THEN pg_get_viewdef(c.oid)
        WHEN c.relkind IN ('i','I') THEN pg_get_indexdef(c.oid) END,
      i.indisvalid,i.indisready))
  FROM rel c LEFT JOIN pg_partitioned_table p ON p.partrelid = c.oid LEFT JOIN pg_index i ON i.indexrelid = c.oid
  UNION ALL
  SELECT 'pg_class'::regclass, c.oid, a.attnum, 'column', c.schema, c.relname, a.attname, '',
    md5(concat_ws('|', format_type(a.atttypid,a.atttypmod),a.attnotnull,a.attidentity,a.attgenerated,
      a.attcollation,pg_get_expr(d.adbin,d.adrelid)))
  FROM rel c JOIN pg_attribute a ON a.attrelid = c.oid LEFT JOIN pg_attrdef d
    ON d.adrelid = c.oid AND d.adnum = a.attnum
  WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind NOT IN ('i','I','S')
  UNION ALL
  SELECT 'pg_constraint'::regclass, k.oid, 0, CASE WHEN k.contype = 'f' THEN 'foreign-key' ELSE 'constraint' END,
    n.nspname, coalesce(c.relname,t.typname,''), k.conname, '', md5(concat_ws('|', k.convalidated, pg_get_constraintdef(k.oid)))
  FROM pg_constraint k JOIN ns n ON n.oid = k.connamespace LEFT JOIN rel c ON c.oid = k.conrelid
    LEFT JOIN pg_type t ON t.oid = k.contypid
  UNION ALL
  SELECT 'pg_proc'::regclass, p.oid, 0, CASE WHEN p.prokind = 'p' THEN 'procedure' ELSE 'function' END,
    n.nspname, '', p.proname, oidvectortypes(p.proargtypes),
    CASE WHEN p.prokind <> 'a' THEN md5(pg_get_functiondef(p.oid)) END
  FROM pg_proc p JOIN ns n ON n.oid = p.pronamespace
  UNION ALL
  SELECT 'pg_type'::regclass,t.oid,0,CASE t.typtype WHEN 'd' THEN 'domain' WHEN 'e' THEN 'enum' ELSE 'type' END,
    n.nspname,'',t.typname,'',md5(concat_ws('|',t.typtype,format_type(t.typbasetype,t.typtypmod),
      t.typnotnull,t.typdefault,(SELECT string_agg(md5(e.enumlabel),',' ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid=t.oid)))
  FROM pg_type t JOIN ns n ON n.oid = t.typnamespace
  UNION ALL
  SELECT 'pg_trigger'::regclass,t.oid,0,'trigger',c.schema,c.relname,t.tgname,'',md5(concat_ws('|', t.tgenabled, pg_get_triggerdef(t.oid)))
  FROM pg_trigger t JOIN rel c ON c.oid = t.tgrelid WHERE NOT t.tgisinternal
  UNION ALL
  SELECT 'pg_policy'::regclass,p.oid,0,'policy',c.schema,c.relname,p.polname,'',
    md5(concat_ws('|',p.polcmd,p.polpermissive,p.polroles,pg_get_expr(p.polqual,p.polrelid),pg_get_expr(p.polwithcheck,p.polrelid)))
  FROM pg_policy p JOIN rel c ON c.oid = p.polrelid
)
SELECT * FROM objects ORDER BY schema, kind, parent, name, signature, classid, objid, subid LIMIT $1`;

const edges = `
WITH keys AS (SELECT * FROM jsonb_to_recordset($1::jsonb) AS x(classid oid,objid oid,subid int)),
relation_keys AS (SELECT objid FROM keys WHERE classid='pg_class'::regclass AND subid=0),
origins AS (
  SELECT classid,objid,subid,classid AS ac,objid AS ao,subid AS asub,'pg_depend'::text AS source FROM keys
  UNION ALL
  SELECT 'pg_rewrite'::regclass,r.oid,0,'pg_class'::regclass,k.objid,0,'pg_rewrite/pg_depend'
    FROM relation_keys k JOIN pg_rewrite r ON r.ev_class=k.objid AND r.rulename='_RETURN'
  UNION ALL
  SELECT 'pg_attrdef'::regclass,d.oid,0,k.classid,k.objid,k.subid,'pg_attrdef/pg_depend'
    FROM keys k JOIN pg_attrdef d ON k.classid='pg_class'::regclass AND d.adrelid=k.objid AND d.adnum=k.subid
), links AS (
  SELECT a.ac,a.ao,a.asub,b.classid AS bc,b.objid AS bo,b.subid AS bsub,a.source,d.deptype::text AS code,''::text AS role
  FROM origins a JOIN pg_depend d ON d.classid=a.classid AND d.objid=a.objid AND d.objsubid=a.subid
    JOIN keys b ON b.classid=d.refclassid AND b.objid=d.refobjid AND b.subid=d.refobjsubid
  WHERE (a.ac,a.ao,a.asub) <> (b.classid,b.objid,b.subid) AND (a.source='pg_depend' OR d.deptype <> 'i')
  UNION ALL
  SELECT k.classid,k.objid,k.subid,k.classid,k.objid,0,'pg_attribute','contained',''
    FROM keys k WHERE k.classid='pg_class'::regclass AND k.subid>0
  UNION ALL
  SELECT 'pg_class'::regclass,h.inhrelid,0,'pg_class'::regclass,h.inhparent,0,'pg_inherits',
    CASE WHEN c.relispartition THEN 'partition' ELSE 'inheritance' END,''
    FROM pg_inherits h JOIN relation_keys k ON k.objid=h.inhrelid JOIN relation_keys p ON p.objid=h.inhparent
    JOIN pg_class c ON c.oid=h.inhrelid
  UNION ALL
  SELECT k.classid,k.objid,k.subid,d.refclassid,d.refobjid,0,'pg_shdepend',d.deptype::text,r.rolname
    FROM keys k JOIN pg_shdepend d ON d.classid=k.classid AND d.objid=k.objid AND d.objsubid=k.subid
    JOIN pg_roles r ON d.refclassid='pg_authid'::regclass AND r.oid=d.refobjid
    WHERE d.dbid=(SELECT oid FROM pg_database WHERE datname=current_database()) AND d.deptype IN ('o','a','r')
)
SELECT * FROM links LIMIT $2`;

const address = (a, b, c) => a + ':' + b + ':' + c;
const relationships = new Map([
  ['n', 'normal'], ['a', 'automatic'], ['i', 'internal'], ['P', 'partition-primary'],
  ['S', 'partition-secondary'], ['e', 'extension-member'], ['x', 'automatic-extension'],
  ['contained', 'contained'], ['partition', 'partition'], ['inheritance', 'inheritance'],
  ['o', 'owner'], ['r', 'policy-role']
]);

/** The caller supplies a scoped PostgreSQL session. All identifiers in SQL are fixed. */
export async function catalogGraph(query, { signal } = {}) {
  signal?.throwIfAborted();
  const version = (await query('SHOW server_version_num')).rows[0];
  const postgresVersion = Math.floor(Number(version.server_version_num) / 10_000);
  if (!Number.isInteger(postgresVersion) || postgresVersion < 14 || postgresVersion > 18) {
    throw new Error('Dependency inspection supports PostgreSQL majors 14 through 18.');
  }
  const builder = createGraph({ mode: 'catalog', postgresVersion });
  builder.note('Shared role evidence is limited to ownership, policy membership and ACL references for objects in this database.');
  builder.note('Definitions are hashed. Object names and dependency metadata remain visible.');
  signal?.throwIfAborted();
  const objectRows = (await query(objects, [limits.nodes + 1])).rows;
  if (objectRows.length > limits.nodes) builder.truncate();
  const keys = [];
  const ids = new Map();
  for (const { classid, objid, subid, fingerprint, signature, ...node } of objectRows.slice(0, limits.nodes)) {
    ids.set(address(classid, objid, subid), builder.add({ ...node, ...(signature && { signature }), ...(fingerprint && { fingerprint }) }));
    keys.push({ classid, objid, subid });
  }
  signal?.throwIfAborted();
  const linkRows = (await query(edges, [JSON.stringify(keys), limits.edges + 1])).rows;
  if (linkRows.length > limits.edges) builder.truncate();
  for (const { ac, ao, asub, bc, bo, bsub, source, code, role } of linkRows.slice(0, limits.edges)) {
    const from = ids.get(address(ac, ao, asub));
    const to = role ? builder.add({ kind: 'role', schema: '', name: role }) : ids.get(address(bc, bo, bsub));
    builder.link(from, to, source === 'pg_shdepend' && code === 'a' ? 'acl-role' : relationships.get(code) ?? 'unknown',
      'catalog-confirmed', { source, code });
  }
  signal?.throwIfAborted();
  return builder.finish();
}

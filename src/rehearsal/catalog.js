import { setTimeout as delay } from 'node:timers/promises';

const snapshotQuery = [
  "SELECT 'schema' AS kind, n.oid::text AS id, n.nspname AS schema, '' AS parent, n.nspname AS name, '[]'::jsonb AS shape, false AS invalid FROM ns n",
  "SELECT 'relation' AS kind, c.oid::text AS id, n.nspname AS schema, '' AS parent, c.relname AS name, jsonb_build_array(c.relkind,c.relpersistence,c.relreplident,CASE WHEN c.relkind IN ('v','m') THEN md5(pg_get_viewdef(c.oid)) WHEN c.relkind IN ('i','I') THEN md5(pg_get_indexdef(c.oid,0,false)) END) AS shape, false AS invalid FROM rel c JOIN pg_namespace n ON n.oid=c.relnamespace",
  "SELECT 'column', c.oid::text||':'||a.attnum::text, n.nspname, c.relname, a.attname, jsonb_build_array(format_type(a.atttypid,a.atttypmod),a.attnotnull,a.attidentity,a.attgenerated,md5(pg_get_expr(d.adbin,d.adrelid))), false FROM rel c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum WHERE a.attnum>0 AND NOT a.attisdropped AND c.relkind IN ('r','p','v','m','f')",
  "SELECT 'constraint', k.oid::text, n.nspname,c.relname,k.conname,jsonb_build_array(k.contype,k.convalidated,md5(pg_get_constraintdef(k.oid))),NOT k.convalidated FROM pg_constraint k JOIN rel c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace",
  "SELECT 'index-status', i.indexrelid::text,n.nspname,c.relname,x.relname,jsonb_build_array(i.indisvalid,i.indisready,i.indisunique),NOT (i.indisvalid AND i.indisready) FROM pg_index i JOIN rel c ON c.oid=i.indrelid JOIN pg_class x ON x.oid=i.indexrelid JOIN pg_namespace n ON n.oid=c.relnamespace",
  "SELECT 'trigger', t.oid::text,n.nspname,c.relname,t.tgname,jsonb_build_array(t.tgenabled,md5(pg_get_triggerdef(t.oid))),false FROM pg_trigger t JOIN rel c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE NOT t.tgisinternal",
  "SELECT 'function', p.oid::text,n.nspname,'',p.proname||'('||pg_get_function_identity_arguments(p.oid)||')',jsonb_build_array(p.prokind,CASE WHEN p.prokind<>'a' THEN md5(pg_get_functiondef(p.oid)) END),false FROM pg_proc p JOIN ns n ON n.oid=p.pronamespace",
  "SELECT 'enum', t.oid::text,n.nspname,'',t.typname,jsonb_build_array(md5(string_agg(e.enumlabel,chr(31) ORDER BY e.enumsortorder))),false FROM pg_type t JOIN ns n ON n.oid=t.typnamespace JOIN pg_enum e ON e.enumtypid=t.oid GROUP BY t.oid,n.nspname,t.typname",
  "SELECT 'sequence', c.oid::text,n.nspname,'',c.relname,jsonb_build_array(s.seqtypid,s.seqstart,s.seqincrement,s.seqmax,s.seqmin,s.seqcache,s.seqcycle),false FROM pg_sequence s JOIN rel c ON c.oid=s.seqrelid JOIN pg_namespace n ON n.oid=c.relnamespace",
  "SELECT DISTINCT 'dependency','',n.nspname,c.relname,md5(pg_describe_object(d.refclassid,d.refobjid,d.refobjsubid)||':'||d.deptype::text||':'||d.objsubid::text),jsonb_build_array(d.deptype),false FROM pg_depend d JOIN rel c ON c.oid=d.objid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE d.classid='pg_class'::regclass AND NOT (d.refclassid='pg_namespace'::regclass)"
].join(' UNION ALL ');
const frame = "WITH ns AS (SELECT oid,nspname FROM pg_namespace WHERE nspname NOT IN ('information_schema','pg_catalog') AND nspname NOT LIKE 'pg\\_%' ESCAPE '\\'), rel AS (SELECT c.* FROM pg_class c JOIN ns n ON n.oid=c.relnamespace WHERE c.relkind IN ('r','p','i','I','v','m','S','f')) ";
const key = row => JSON.stringify([row.kind, row.schema, row.parent, row.name]);
const object = row => ({ kind: row.kind, schema: row.schema, parent: row.parent, name: row.name, invalid: row.invalid, shape: row.shape });

export async function snapshot(client) {
  const { rows } = await client.query(frame + snapshotQuery + ' ORDER BY 1,3,4,5 LIMIT 2001');
  if (rows.length > 2000) throw Object.assign(new Error('Schema snapshot exceeds 2000 objects'), { code: 'PGSAFE_SCHEMA_LIMIT' });
  return rows;
}

export function compareSchema(before, after) {
  const earlier = new Map(before.map(row => [key(row), row]));
  const later = new Map(after.map(row => [key(row), row]));
  const identities = new Map(after.filter(row => row.id).map(row => [row.kind + ':' + row.id, row]));
  const priorIdentities = new Set(before.filter(row => row.id).map(row => row.kind + ':' + row.id));
  const matched = new Set();
  const changes = [];
  for (const [id, old] of earlier) {
    const same = later.get(id);
    const byIdentity = old.id && identities.get(old.kind + ':' + old.id);
    const current = byIdentity || (same && !priorIdentities.has(same.kind + ':' + same.id) ? same : undefined);
    if (!current) {
      changes.push({ change: 'removed', before: object(old) });
      continue;
    }
    matched.add(key(current));
    if (id !== key(current)) changes.push({ change: 'renamed-or-moved', before: object(old), after: object(current), evidence: 'same-catalog-identity' });
    else if (JSON.stringify(old.shape) !== JSON.stringify(current.shape)) {
      changes.push({ change: 'modified', before: object(old), after: object(current) });
    }
  }
  for (const [id, row] of later) {
    if (!matched.has(id)) changes.push({ change: 'added', after: object(row) });
  }
  const added = changes.filter(change => change.change === 'added' && change.after.kind === 'column');
  const removed = changes.filter(change => change.change === 'removed' && change.before.kind === 'column');
  const fingerprint = value => JSON.stringify([value.schema, value.parent, value.shape]);
  const renameCandidates = removed.flatMap(({ before }) => {
    const shape = fingerprint(before);
    const possibilities = added.filter(({ after }) => fingerprint(after) === shape);
    if (possibilities.length !== 1 || removed.filter(change => fingerprint(change.before) === shape).length !== 1) return [];
    return [{ before, after: possibilities[0].after, evidence: 'matching-column-shape' }];
  });
  const invalid = after.filter(row => row.invalid);
  return {
    changes: changes.slice(0, 500), changeCount: changes.length,
    renameCandidates: renameCandidates.slice(0, 100),
    invalidObjects: invalid.slice(0, 200).map(object), invalidObjectCount: invalid.length,
    truncated: changes.length > 500 || renameCandidates.length > 100 || invalid.length > 200
  };
}

const lockQuery = "SELECT l.pid,l.locktype,l.mode,l.granted,COALESCE(n.nspname||'.'||c.relname,'') AS relation,a.wait_event_type,a.wait_event,CASE WHEN NOT l.granted THEN pg_blocking_pids(l.pid) ELSE '{}' END AS blockers FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid LEFT JOIN pg_class c ON c.oid=l.relation AND l.database=(SELECT oid FROM pg_database WHERE datname=current_database()) LEFT JOIN pg_namespace n ON n.oid=c.relnamespace WHERE a.usename='pgsafe_rehearsal' ORDER BY NOT l.granted DESC,l.mode='AccessExclusiveLock' DESC,l.pid,l.mode LIMIT 129";

export async function observeLocks(client, interval, signal, finished) {
  const report = { samples: 0, maxBlockedSessions: 0, maxObservedBlockingMs: 0, locks: [], truncated: false };
  const seen = new Map();
  let waits = new Map();
  while (!signal.aborted && !finished()) {
    const { rows } = await client.query(lockQuery);
    report.samples++;
    if (rows.length > 128) report.truncated = true;
    const next = new Map();
    const now = performance.now();
    for (const lock of rows.slice(0, 128)) {
      const key = JSON.stringify(lock);
      if (!seen.has(key) && seen.size < 256) seen.set(key, { ...lock, observations: 0 });
      else if (!seen.has(key)) report.truncated = true;
      if (seen.has(key)) seen.get(key).observations++;
      if (!lock.granted && lock.blockers.length) {
        const start = waits.get(lock.pid) ?? now;
        next.set(lock.pid, start);
        report.maxObservedBlockingMs = Math.max(report.maxObservedBlockingMs, Math.round(now - start));
      }
    }
    waits = next;
    report.maxBlockedSessions = Math.max(report.maxBlockedSessions, waits.size);
    if (!finished()) await delay(interval, undefined, { signal }).catch(error => { if (!signal.aborted) throw error; });
  }
  report.locks = [...seen.values()];
  return report;
}

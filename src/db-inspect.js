/** Read-only catalog snapshot. Never executes user-supplied SQL or changes session state. */
export async function inspectDatabase(query, { limit = 50 } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('limit must be between 1 and 200');
  const version = await query('SHOW server_version_num');
  const versionNum = Number(version.rows?.[0]?.server_version_num);
  if (!Number.isInteger(versionNum) || versionNum < 100000) throw new Error('Unable to determine PostgreSQL server version');
  const tables = await query(`SELECT n.nspname AS schema_name, c.relname AS table_name,
    c.reltuples::bigint AS estimated_rows, pg_catalog.pg_total_relation_size(c.oid) AS bytes
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE c.relkind IN ('r','p') AND n.nspname NOT IN ('pg_catalog','information_schema')
    AND n.nspname NOT LIKE 'pg_toast%' ORDER BY pg_catalog.pg_total_relation_size(c.oid) DESC LIMIT $1`, [limit]);
  return { postgresVersion: Math.floor(versionNum / 10000), source: 'read-only PostgreSQL catalog', confidence: 'estimates', tables: tables.rows.map(r => ({ schema: r.schema_name, table: r.table_name, estimatedRows: Number(r.estimated_rows), bytes: Number(r.bytes) })) };
}

export function inspectionConnectionConfig(value) {
  if (!value) throw new Error('Database URL is required');
  let url, user, database, password;
  try {
    url = new URL(value);
    user = decodeURIComponent(url.username);
    database = decodeURIComponent(url.pathname.slice(1));
    password = decodeURIComponent(url.password);
  } catch {
    throw new Error('Invalid PostgreSQL inspection URL');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = url.port ? Number(url.port) : 5432;
  if (!['postgresql:', 'postgres:'].includes(url.protocol) || url.hash || !host ||
      !user || !database || url.pathname.slice(1).includes('/') || port < 1 ||
      /[\x00-\x1f\x7f]/.test(host + user + database) || password.includes('\0')) {
    throw new Error('Invalid PostgreSQL inspection URL');
  }
  if ([...url.searchParams.keys()].some(key => key !== 'sslmode') || url.searchParams.getAll('sslmode').length > 1) {
    throw new Error('Only one sslmode parameter is supported in PostgreSQL inspection URLs');
  }
  const mode = url.searchParams.get('sslmode') ?? 'verify-full';
  const loopback = ['127.0.0.1', '::1', 'localhost'].includes(host.toLowerCase());
  if (!['verify-full', 'require'].includes(mode) && !(mode === 'disable' && loopback)) {
    throw new Error('PostgreSQL inspection requires verified TLS. sslmode=disable is available only on loopback.');
  }
  return { host, port, user, database, password, ssl: mode === 'disable' ? false : { rejectUnauthorized: true } };
}

export async function inspectDatabaseUrl(url, options) {
  return withReadOnlyInspection(inspectionConnectionConfig(url), query => inspectDatabase(query, options));
}

export async function withReadOnlyInspection(config, read, { signal, repeatable = false } = {}) {
  signal?.throwIfAborted();
  const { default: pg } = await import('pg');
  const client = new pg.Client({
    ...config, connectionTimeoutMillis: 5000, query_timeout: 5000, statement_timeout: 5000,
    application_name: 'pg-safe-migrate-inspect', options: '-c search_path=pg_catalog',
    replication: 'false', sslnegotiation: 'postgres'
  });
  let closing;
  const close = () => closing ??= client.end().catch(() => {});
  const cancel = () => { void close(); };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    signal?.throwIfAborted();
    await client.connect();
    // Read-only transaction protects against accidental writes; query budget is bounded.
    await client.query(repeatable ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN READ ONLY');
    await client.query("SET LOCAL statement_timeout = '5s'");
    const result = await read((sql, params) => {
      signal?.throwIfAborted();
      return client.query(sql, params);
    });
    await client.query('ROLLBACK');
    signal?.throwIfAborted();
    return result;
  } catch {
    signal?.throwIfAborted();
    throw new Error('Database inspection failed. Check connectivity, credentials, TLS trust and catalog permissions.');
  } finally {
    signal?.removeEventListener('abort', cancel);
    await close();
  }
}

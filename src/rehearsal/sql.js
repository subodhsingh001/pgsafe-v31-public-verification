import pg from 'pg';
import { parseSqlFile } from '../parser.js';

const executableWorkload = new Set(['SelectStmt', 'InsertStmt', 'UpdateStmt', 'DeleteStmt', 'MergeStmt']);

export async function prepare(entry, policy, workload = false) {
  let parsed;
  try {
    if (entry.sql.includes('\0')) throw new Error('Embedded NUL');
    parsed = await parseSqlFile(entry.sql, { details: true, ranges: true });
  } catch {
    throw new Error('SQL syntax validation failed in ' + entry.file);
  }
  if (!parsed.length || parsed.length > 500) throw new Error('Expected 1–500 statements in ' + entry.file);
  if (workload && parsed.some(({ stmt }) => !executableWorkload.has(Object.keys(stmt)[0]))) {
    throw new Error('Custom workload accepts SELECT, INSERT, UPDATE, DELETE and MERGE statements');
  }
  return { ...entry, statements: parsed.map(({ stmt, offset, end }) => {
    const type = Object.keys(stmt)[0];
    if (stmt.CopyStmt && !stmt.CopyStmt.filename) throw new Error('Streaming COPY is unsupported in rehearsal');
    if (policy === 'file' && stmt.TransactionStmt) throw new Error('File transactions cannot contain explicit transaction statements');
    if (stmt.VariableSetStmt?.name === 'standard_conforming_strings') throw new Error('Rehearsal requires standard_conforming_strings');
    const destructive = ['DropStmt', 'DropdbStmt', 'DeleteStmt', 'TruncateStmt', 'UpdateStmt', 'MergeStmt'].includes(type) ||
      stmt.AlterTableStmt?.cmds?.some(command => command.AlterTableCmd?.subtype === 'AT_DropColumn');
    return { type, destructive, transaction: stmt.TransactionStmt, sql: entry.sql.slice(offset, end), offset };
  }) };
}

export function diagnostic(error) {
  if (error?.code === 'PGSAFE_CANCELLED') return { kind: 'cancelled' };
  if (error?.code === 'PGSAFE_TIMEOUT') return { kind: 'overall-timeout' };
  if (error?.code === '55P03') return {
    kind: /lock timeout/i.test(error.message) ? 'lock-timeout' : 'lock-not-available', sqlState: error.code
  };
  if (error?.code === '57014') return {
    kind: /statement timeout/i.test(error.message) ? 'statement-timeout' : 'query-cancelled',
    sqlState: error.code
  };
  if (error?.code === '40P01') return { kind: 'deadlock', sqlState: error.code };
  if (error?.code === 'PGSAFE_OUTPUT') return { kind: 'output-limit' };
  return /^[0-9A-Z]{5}$/.test(error?.code ?? '') ? { kind: 'sql-error', sqlState: error.code } : { kind: 'session-error' };
}

export function executeStatement(client, text) {
  return new Promise((resolve, reject) => {
    const query = new pg.Query({ text, queryMode: 'extended', rowMode: 'array' });
    query.on('row', () => {});
    query.once('error', reject);
    query.once('end', result => resolve(result));
    try { client.query(query); } catch (error) { reject(error); }
  });
}

export async function executeFile(runtime, entry, stage, policy, signal) {
  const started = performance.now();
  const result = { stage, file: entry.file, passed: false, statements: [], committedStatements: 0 };
  let client;
  let pending = 0;
  const savepoints = [];
  try {
    client = await runtime.connect(stage);
    if (policy === 'file') await executeStatement(client, 'BEGIN');
    for (const statement of entry.statements) {
      signal.throwIfAborted();
      const start = performance.now();
      let entryResult;
      try {
        const outcome = await executeStatement(client, statement.sql);
        entryResult = { passed: true, command: outcome.command, rowCount: outcome.rowCount };
        const transaction = statement.transaction;
        if (!transaction) pending++;
        if (transaction?.kind === 'TRANS_STMT_SAVEPOINT') {
          savepoints.push({ name: transaction.savepoint_name, pending });
        }
        if (['TRANS_STMT_ROLLBACK_TO', 'TRANS_STMT_RELEASE'].includes(transaction?.kind)) {
          const position = savepoints.map(savepoint => savepoint.name).lastIndexOf(transaction.savepoint_name);
          if (position >= 0) {
            if (transaction.kind === 'TRANS_STMT_ROLLBACK_TO') pending = savepoints[position].pending;
            savepoints.splice(position + (transaction.kind === 'TRANS_STMT_ROLLBACK_TO' ? 1 : 0));
          }
        }
        if (client.transactionStatus === 'I' || (transaction?.chain && ['COMMIT', 'ROLLBACK'].includes(outcome.command))) {
          if (outcome.command !== 'ROLLBACK') result.committedStatements += pending;
          pending = 0;
          savepoints.length = 0;
        }
      } catch (error) {
        entryResult = { passed: false, error: diagnostic(signal.aborted ? signal.reason : error) };
        throw error;
      } finally {
        result.statements.push({ statement: result.statements.length + 1, type: statement.type,
          durationMs: Math.round(performance.now() - start), ...entryResult });
      }
    }
    if (policy === 'file') {
      const outcome = await executeStatement(client, 'COMMIT');
      if (outcome.command !== 'COMMIT') throw Object.assign(new Error(), { code: '25P02' });
      result.committedStatements += pending;
    } else if (client.transactionStatus !== 'I') {
      result.error = { kind: 'unclosed-transaction' };
      return result;
    }
    result.passed = true;
  } catch (error) {
    result.error = diagnostic(signal.aborted ? signal.reason : error);

  } finally {
    if (client) await client.end();
    result.durationMs = Math.round(performance.now() - started);
    result.partialExecution = !result.passed && result.committedStatements > 0;
  }
  return result;
}

export const identifier = value => '"' + String(value).replaceAll('"', '""') + '"';
export const relation = (schema, name) => identifier(schema) + '.' + identifier(name);


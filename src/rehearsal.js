import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { analyzeFiles } from './analysis.js';
import { normalizeConfig, resolveEntries } from './rehearsal/config.js';
import { createDockerRuntime } from './rehearsal/docker.js';
import { diagnostic, executeFile, prepare } from './rehearsal/sql.js';
import { discoverTables, seedTables } from './rehearsal/data.js';
import { queriesFor, runWorkload } from './rehearsal/workload.js';
import { compareSchema, observeLocks, snapshot } from './rehearsal/catalog.js';
import { safeText, assess } from './rehearsal/report.js';
import { catalogGraph } from './dependencies/catalog.js';
import { compareGraphs } from './dependencies/graph.js';
import { migrationImpact } from './dependencies/impact.js';

const { version } = createRequire(import.meta.url)('../package.json');
const rank = ['low', 'moderate', 'high', 'critical'];

export async function rehearse(input, { signal, root, progress = () => {}, runtimeFactory = createDockerRuntime } = {}) {
  const config = normalizeConfig(input);
  const controller = new AbortController();
  const cancel = () => controller.abort(Object.assign(new Error('Simulation cancelled'), { code: 'PGSAFE_CANCELLED' }));
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  const timer = setTimeout(() => controller.abort(Object.assign(new Error('Simulation deadline exceeded'), { code: 'PGSAFE_TIMEOUT' })), config.timeoutSeconds * 1000);
  const runSignal = controller.signal;
  const id = randomUUID();
  const started = performance.now();
  const runtime = runtimeFactory(id, config, runSignal);
  const { target, baseline, verifySql, rollback, rollbackVerifySql, workloadSql, rowsByTable, ...settings } = config;
  const report = {
    schemaVersion: 1, simulationId: id, pgsafeVersion: version, postgresVersion: Number(config.postgresVersion),
    status: 'initializing', configuration: { ...settings, rowsByTable: Object.fromEntries(Object.entries(rowsByTable).map(([key, value]) => [safeText(key), value])) },
    environment: { network: 'none', publishedPorts: 0, cpus: config.cpus, memoryMiB: config.memoryMiB, diskMiB: config.diskMiB, pids: 128 },
    migrationFiles: [], staticFindings: [], steps: [], workload: {}, schema: {}, limitations: [
      'Disposable rehearsal cannot guarantee production safety or zero downtime.',
      'Lock polling can miss short locks. Blocking durations are estimates between adjacent samples.',
      'Schema restoration does not establish data restoration. Supply rollback data assertions.',
      'Only bounded synthetic data and configured workloads are represented.'
    ]
  };
  let activeStage = 'validation';
  const stage = name => { runSignal.throwIfAborted(); activeStage = name; progress(name); };
  const execute = async (entry, name, policy = 'script') => {
    stage(name);
    const result = await executeFile(runtime, entry, name, policy, runSignal);
    result.file = safeText(result.file);
    report.steps.push(result);
    runSignal.throwIfAborted();
    return result;
  };
  async function orchestrate() {
    stage('validation');
    const entries = resolveEntries(config, root);
    report.migrationFiles = entries.migrations.map(entry => safeText(entry.file));
    const migrations = [];
    for (const entry of entries.migrations) {
      runSignal.throwIfAborted();
      migrations.push(await prepare(entry, config.transaction));
    }
    if (migrations.reduce((sum, entry) => sum + entry.statements.length, 0) > 1500) throw new Error('Migration set exceeds 1500 statements');
    const auxiliaries = {};
    for (const [name, entry] of Object.entries(entries)) {
      if (name !== 'migrations') auxiliaries[name] = await prepare(entry, name === 'rollback' ? config.transaction : 'script', name === 'workloadSql');
    }
    const findings = await analyzeFiles(migrations, { postgresVersion: Number(config.postgresVersion) });
    report.potentiallyIrreversible = migrations.flatMap(entry => entry.statements.flatMap(({ type, destructive }, index) => destructive ? [{ file: safeText(entry.file), statement: index + 1, type }] : []));
    report.staticFindingCount = findings.length;
    report.staticFindings = findings.slice(0, 500).map(finding => ({
      ruleId: finding.ruleId, severity: finding.severity, file: safeText(finding.file), line: finding.line, column: finding.column, lock: finding.lock
    }));
    report.criticalStaticFindings = findings.some(finding => finding.severity === 'error');
    report.rollback = rollback ? { status: 'pending', dataVerifiedByAssertions: false } : { status: 'not-requested' };

    stage('docker');
    Object.assign(report.environment, await runtime.start());
    const admin = await runtime.connect('admin');
    await admin.query("CREATE ROLE pgsafe_rehearsal LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION");
    await admin.query('ALTER DATABASE postgres OWNER TO pgsafe_rehearsal');
    const { rows: [server] } = await admin.query("SELECT current_setting('server_version') AS version");
    report.serverVersion = server.version;
    if (String(server.version).split('.')[0] !== config.postgresVersion) throw new Error('Unexpected PostgreSQL server major');
    await admin.query('SET search_path = pg_catalog');
    const dependencySnapshot = async phase => {
      if (!config.dependencies) return;
      report.dependencies ??= { schemaVersion: 1, snapshots: {}, comparisons: {}, limitations: [] };
      try {
        const graph = await catalogGraph((sql, params) => admin.query(sql, params), { signal: runSignal });
        const evidence = report.dependencies;
        evidence.snapshots[phase] = graph;
        if (phase === 'baseline') {
          const predictions = [];
          for (const { file, sql } of entries.migrations.slice(0, 10)) {
            const impact = await migrationImpact(graph, sql, { file, depth: 4, resultLimit: 100,
              operationLimit: 50, includeFindings: false, signal: runSignal });
            predictions.push({ file, analysis: impact.analysis, truncated: impact.truncated });
          }
          evidence.predictions = predictions;
          if (entries.migrations.length > predictions.length) evidence.limitations.push('Prediction covers the first ten migrations.');
        } else if (evidence.snapshots.baseline) {
          const difference = compareGraphs(evidence.snapshots.baseline, graph);
          evidence.comparisons[phase] = difference;
          if (phase === 'migration') {
            const predicted = new Set((evidence.predictions ?? []).flatMap(item =>
              item.analysis.flatMap(operation => [...(operation.targets ?? []), ...operation.affected.map(affected => affected.id)])));
            const observed = new Set([...difference.nodes.removed, ...difference.nodes.modified].map(node => node.id));
            evidence.predictionComparison = {
              predictedAndChanged: [...predicted].filter(id => observed.has(id)),
              predictedWithoutObservedChange: [...predicted].filter(id => !observed.has(id)),
              changedOutsidePrediction: [...observed].filter(id => !predicted.has(id))
            };
          }
        }
      } catch {
        runSignal.throwIfAborted();
        report.dependencies.limitations.push('Dependency evidence unavailable for ' + phase + '.');
      }
    };

    if (auxiliaries.baseline && !(await execute(auxiliaries.baseline, 'baseline')).passed) return false;
    const requiresData = config.rows > 0 || Object.values(rowsByTable).some(Boolean);
    const builtIn = !['none', 'custom'].includes(config.workload);
    const tables = requiresData || builtIn ? await discoverTables(admin) : new Map();
    if (requiresData) {
      stage('synthetic-data');
      const seeder = await runtime.connect('seed');
      try { report.syntheticData = await seedTables(seeder, tables, config, runSignal); }
      finally { await seeder.end(); }
      if (!report.syntheticData.passed) return false;
    }
    stage('baseline-snapshot');
    const before = await snapshot(admin);
    await dependencySnapshot('baseline');
    const workloadClients = [];
    let queries;
    const workload = () => runWorkload(workloadClients, queries, config, runSignal);
    if (config.workload !== 'none') {
      stage('workload-before');
      queries = queriesFor(config.workload, tables, auxiliaries.workloadSql);
      for (let i = 0; i < config.concurrency; i++) workloadClients.push(await runtime.connect('workload'));
      if (config.warmupMs) await runWorkload(workloadClients, queries, config, runSignal, { duration: config.warmupMs });
      report.workload.before = await workload();
    }

    stage('migration');
    let finished = false;
    const monitoring = observeLocks(admin, config.sampleMs, runSignal, () => finished)
      .then(result => { report.locks = result; }, error => { report.monitorError = diagnostic(error); });
    const concurrent = queries
      ? runWorkload(workloadClients, queries, config, runSignal, { duration: Infinity, finished: () => finished }).then(result => { report.workload.during = result; })
      : Promise.resolve();
    let migrationsPassed = true;
    try {
      for (const file of migrations) {
        if (!(await execute(file, 'migration', config.transaction)).passed) { migrationsPassed = false; break; }
      }
    } finally {
      finished = true;
      await Promise.all([monitoring, concurrent]);
    }
    runSignal.throwIfAborted();
    if (queries) {
      if (migrationsPassed) {
        stage('workload-after');
        report.workload.after = await workload();
      }
      await Promise.all(workloadClients.map(client => client.end()));
    }
    const verified = !migrationsPassed || !auxiliaries.verifySql || (await execute(auxiliaries.verifySql, 'verification')).passed;
    stage('migration-snapshot');
    const migrated = await snapshot(admin);
    report.schema.migration = compareSchema(before, migrated);
    await dependencySnapshot('migration');
    if (migrationsPassed && auxiliaries.rollback) {
      const step = await execute(auxiliaries.rollback, 'rollback', config.transaction);
      report.rollback = { status: step.passed ? 'executed' : 'failed', durationMs: step.durationMs, dataVerifiedByAssertions: false };
      stage('rollback-snapshot');
      report.schema.rollback = compareSchema(before, await snapshot(admin));
      await dependencySnapshot('rollback');
      report.rollback.schemaRestored = report.schema.rollback.changes.length === 0;
      if (step.passed && auxiliaries.rollbackVerifySql) {
        report.rollback.dataVerifiedByAssertions = (await execute(auxiliaries.rollbackVerifySql, 'rollback-verification')).passed;
        if (!report.rollback.dataVerifiedByAssertions) report.rollback.status = 'verification-failed';
      }
    }
    report.partialExecution = !migrationsPassed && report.steps.some(step => step.stage === 'migration' && step.committedStatements > 0);
    return migrationsPassed && verified && !report.monitorError &&
      (!rollback || (report.rollback.status === 'executed' && report.rollback.schemaRestored));
  }
  try {
    report.status = await orchestrate() ? 'completed' : 'failed';
  } catch (error) {
    const applied = report.steps.filter(step => step.stage === 'migration');
    report.partialExecution = applied.some(step => step.committedStatements > 0) && (applied.length < report.migrationFiles.length || applied.some(step => !step.passed));
    const problem = runSignal.aborted ? runSignal.reason : error;
    report.status = problem.code === 'PGSAFE_CANCELLED' ? 'cancelled' : problem.code === 'PGSAFE_TIMEOUT' ? 'timed-out' : 'failed';
    const safeDiagnostic = ['PGSAFE_CANCELLED', 'PGSAFE_TIMEOUT', 'PGSAFE_DOCKER', 'PGSAFE_SCHEMA_LIMIT'].includes(problem.code) ||
      ['validation', 'synthetic-data', 'workload-before'].includes(activeStage) && !problem.severity;
    report.failure = { stage: activeStage, ...diagnostic(problem), ...(safeDiagnostic ? { message: safeText(problem.message) } : {}) };
    if (report.failure.message && ['ENOENT', 'EACCES', 'EPERM'].includes(problem.code)) report.failure.message = 'Simulation inputs could not be opened.';
    report.infrastructureFailure = problem.code === 'PGSAFE_DOCKER' || activeStage === 'validation';
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    try { await runtime.cleanup(); }
    catch (error) {
      report.status = 'failed';
      report.infrastructureFailure = true;
      report.cleanupError = error.code === 'PGSAFE_DOCKER' ? safeText(error.message) : 'Disposable Docker cleanup failed';
    }
  }
  report.durationMs = Math.round(performance.now() - started);
  report.risk = assess(report, config);
  report.passed = report.status === 'completed' && !report.risk.thresholdExceeded && rank.indexOf(report.risk.category) < rank.indexOf(config.failOn);
  return report;
}

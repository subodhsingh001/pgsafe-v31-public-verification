import fs from 'node:fs';
import path from 'node:path';
import { SIMULATION_VERSIONS } from '../simulator.js';

const ranges = {
  rows: [0, 50_000, 0], seed: [0, 2 ** 32 - 1, 1], concurrency: [1, 8, 2],
  warmupMs: [0, 30_000, 0], workloadMs: [100, 30_000, 1000],
  lockTimeoutMs: [10, 30_000, 2000], statementTimeoutMs: [10, 60_000, 10_000],
  timeoutSeconds: [10, 300, 90], sampleMs: [100, 5000, 250],
  memoryMiB: [256, 1024, 512], cpus: [1, 2, 1], diskMiB: [64, 512, 256],
  maxP95Ms: [1, 60_000], maxWorkloadErrors: [0, 4096]
};
const choices = {
  postgresVersion: [SIMULATION_VERSIONS, '16'],
  transaction: [['script', 'file'], 'script'],
  workload: [['none', 'read', 'write', 'mixed', 'custom'], 'none'],
  failOn: [['low', 'moderate', 'high', 'critical'], 'high'],
  format: [['text', 'json', 'html'], 'text']
};
const files = ['baseline', 'verifySql', 'rollback', 'rollbackVerifySql', 'workloadSql'];
const presets = { small: 100, medium: 1000, large: 10_000 };

export function normalizeConfig(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Expected a simulation configuration object');
  const allowed = [...Object.keys(ranges), ...Object.keys(choices), ...files, 'target', 'rowsByTable', 'dataPreset', 'dependencies'];
  if (Object.keys(input).some(key => !allowed.includes(key))) throw new Error('Unknown simulation configuration setting');
  const config = {};
  if (input.dependencies !== undefined) {
    if (typeof input.dependencies !== 'boolean') throw new Error('Dependencies must be true or false');
    config.dependencies = input.dependencies;
  }
  for (const [key, [values, fallback]] of Object.entries(choices)) {
    const value = input[key] === undefined ? fallback : input[key];
    config[key] = key === 'postgresVersion' && typeof value === 'number' ? String(value) : value;
    if (!values.includes(config[key])) throw new Error('Invalid ' + key + ': expected ' + values.join(', '));
  }
  if (input.dataPreset !== undefined && (typeof input.dataPreset !== 'string' || !Object.hasOwn(presets, input.dataPreset))) {
    throw new Error('Invalid dataPreset');
  }
  for (const [key, [min, max, fallback]] of Object.entries(ranges)) {
    const value = input[key] ?? (key === 'rows' && input.dataPreset ? presets[input.dataPreset] : fallback);
    if (input[key] === null || (value !== undefined && (!Number.isSafeInteger(value) || value < min || value > max))) {
      throw new Error(key + ' must be an integer between ' + min + ' and ' + max);
    }
    if (value !== undefined) config[key] = value;
  }
  for (const key of ['target', ...files]) {
    if (input[key] === undefined && key !== 'target') continue;
    if (typeof input[key] !== 'string' || !input[key].trim() || input[key].length > 4096 || /[\x00-\x1f\x7f]/.test(input[key])) {
      throw new Error('Invalid ' + key + ' path');
    }
    config[key] = input[key];
  }
  const counts = input.rowsByTable === undefined ? {} : input.rowsByTable;
  if (!counts || typeof counts !== 'object' || Array.isArray(counts) || Object.keys(counts).length > 100 ||
      Object.entries(counts).some(([key, value]) => !key || key.length > 256 || !Number.isInteger(value) || value < 0 || value > 50_000)) {
    throw new Error('rowsByTable must map up to 100 schema-qualified table names to row counts of 0–50000');
  }
  config.rowsByTable = Object.assign(Object.create(null), counts);
  if ((config.workload === 'custom') !== Boolean(config.workloadSql)) throw new Error('Custom workload requires workloadSql');
  if (config.workload === 'none' && (config.maxP95Ms !== undefined || config.maxWorkloadErrors !== undefined)) throw new Error('Workload thresholds require a workload');
  if (config.rollbackVerifySql && !config.rollback) throw new Error('Rollback verification requires rollback SQL');
  if (config.lockTimeoutMs > config.statementTimeoutMs) throw new Error('lockTimeoutMs must not exceed statementTimeoutMs');
  return config;
}

export function checkedPath(file, root) {
  const resolved = path.resolve(root ?? process.cwd(), file);
  if (root) {
    const relative = path.relative(root, resolved);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('Simulation input escapes its allowed directory');
  }
  const base = path.parse(resolved).root;
  if (/[\x00-\x1f\x7f]/.test(resolved) || (process.platform === 'win32' && !/^[a-z]:\\$/i.test(base))) throw new Error('Simulation inputs require local paths');
  let current = base;
  for (const segment of resolved.slice(base.length).split(path.sep).filter(Boolean)) {
    if (process.platform === 'win32' && /[:<>|?*]|[. ]$|^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(segment)) throw new Error('Invalid Windows path component');
    current = path.join(current, segment);
    if (fs.lstatSync(current).isSymbolicLink()) throw new Error('Symbolic links are not allowed in simulation input paths');
  }
  return resolved;
}

export function readBounded(file, limit) {
  if (!fs.lstatSync(file).isFile()) throw new Error('Expected a regular file');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw new Error('Expected a regular file of at most ' + limit + ' bytes');
    const bytes = Buffer.alloc(stat.size + 1);
    const length = fs.readSync(fd, bytes);
    if (length !== stat.size) throw new Error('Simulation input changed while reading');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length));
  } finally {
    fs.closeSync(fd);
  }
}

export function resolveEntries(config, root) {
  const target = checkedPath(config.target, root);
  const targets = [];
  if (fs.lstatSync(target).isDirectory()) {
    const directory = fs.opendirSync(target);
    try {
      let scanned = 0;
      for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
        if (++scanned > 50_000) throw new Error('Migration directory exceeds 50000 entries');
        if (entry.name.toLowerCase().endsWith('.sql')) targets.push(path.join(target, entry.name));
        if (targets.length > 100) throw new Error('Expected 1–100 top-level migration files');
      }
    } finally {
      directory.closeSync();
    }
    targets.sort();
  } else targets.push(target);
  if (!targets.length || targets.length > 100) throw new Error('Expected 1–100 top-level migration files');
  let total = 0;
  const read = file => {
    const resolved = checkedPath(file, root);
    const sql = readBounded(resolved, 1024 * 1024);
    total += Buffer.byteLength(sql);
    if (total > 4 * 1024 * 1024) throw new Error('Total simulation input exceeds 4 MiB');
    return { file: path.basename(resolved), sql };
  };
  return { migrations: targets.map(read), ...Object.fromEntries(files.filter(key => config[key]).map(key => [key, read(config[key])])) };
}

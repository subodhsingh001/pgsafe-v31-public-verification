import { execFile, spawn } from 'node:child_process';
import { Duplex, Transform } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { isolationArgs } from '../simulator.js';

const dockerArgs = ['--host', process.platform === 'win32' ? 'npipe:////./pipe/docker_engine' : 'unix:///var/run/docker.sock'];
const bridge = 'exec 3<>/dev/tcp/127.0.0.1/5432 || exit; cat <&3 & receiver=$!; cat >&3; kill "$receiver" 2>/dev/null; wait "$receiver"';
const ownerLabel = 'com.pgsafe.rehearsal';
const dockerOptions = { windowsHide: true, shell: false };
const dockerEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^DOCKER_(HOST|CONTEXT|TLS|TLS_VERIFY|CERT_PATH)$/i.test(key)));

export function creationArgs(id, config) {
  const data = config.postgresVersion === '18' ? '/var/lib/postgresql' : '/var/lib/postgresql/data';

  return ['create', '--pull', 'never', '--name', 'pgsafe-rehearsal-' + id, '--label', ownerLabel + '=' + id,
    ...isolationArgs(config), '--memory-swap', config.memoryMiB + 'm',
    '--log-driver', 'none',
    '--tmpfs', data + ':rw,nosuid,nodev,noexec,size=' + config.diskMiB + 'm',
    '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=16m',
    '--read-only', '--tmpfs', '/var/run/postgresql:rw,nosuid,nodev,noexec,size=4m',
    '-e', 'PGDATA=' + data + '/pgdata', '-e', 'POSTGRES_HOST_AUTH_METHOD=trust',
    'postgres:' + config.postgresVersion, '-c', 'listen_addresses=127.0.0.1',
    '-c', 'standard_conforming_strings=on', '-c', 'max_connections=24',
    '-c', 'max_prepared_transactions=0', '-c', 'max_parallel_workers=0',
    '-c', 'temp_file_limit=32768', '-c', 'statement_timeout=' + config.statementTimeoutMs,
    '-c', 'lock_timeout=' + config.lockTimeoutMs, '-c', 'idle_in_transaction_session_timeout=65000'];
}

function call(args, { signal, timeout = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile('docker', [...dockerArgs, ...args], {
      ...dockerOptions, env: dockerEnv(), signal, timeout, maxBuffer: 8192
    }, (error, stdout, stderr) => {
      if (signal?.aborted) return reject(signal.reason);
      resolve({ error, stdout: stdout.trim(), stderr });
    });
  });
}

function localFailure(message) {
  return Object.assign(new Error(message), { code: 'PGSAFE_DOCKER' });
}

export function createDockerRuntime(id, config, signal, { run = call, readinessMs = 45_000 } = {}) {
  const name = 'pgsafe-rehearsal-' + id;
  let container;
  let attempted = false;
  let imageId;
  const clients = new Set();

  async function start() {
    const version = await run(['info', '--format', '{{.OSType}}'], { signal });
    if (version.error || version.stdout !== 'linux') {
      throw localFailure('Docker Linux engine unavailable. Start Docker, verify local daemon access, and retry.');
    }
    const image = 'postgres:' + config.postgresVersion;
    const cached = await run(['image', 'inspect', '--format', '{{.Id}}', image], { signal });
    if (cached.error) {
      const pulled = await run(['pull', '--quiet', image], { signal, timeout: 120_000 });
      if (pulled.error) throw localFailure('Could not pull the allowed PostgreSQL image. Verify Docker registry access.');
    }
    attempted = true;
    const created = await run(creationArgs(id, config), { signal, timeout: 120_000 });
    if (created.error || !/^[a-f0-9]{64}$/.test(created.stdout)) {
      throw localFailure('Docker could not create the bounded PostgreSQL container. Verify image access and resource support.');
    }
    container = created.stdout;
    const metadata = await run(['inspect', '--format', '{{.Image}}', container], { signal });
    if (/^sha256:[a-f0-9]{64}$/.test(metadata.stdout)) imageId = metadata.stdout;
    const started = await run(['start', container], { signal });
    if (started.error) throw localFailure('Docker could not start disposable PostgreSQL.');
    const deadline = performance.now() + readinessMs;
    while (performance.now() < deadline) {
      const ready = await run(['exec', container, 'pg_isready', '-h', '127.0.0.1', '-d', 'postgres', '-U', 'postgres'], {
        signal, timeout: Math.min(3000, Math.max(1, Math.ceil(deadline - performance.now())))
      });
      if (!ready.error) return { imageId };
      await delay(250, undefined, { signal });
    }
    throw localFailure('Disposable PostgreSQL did not become ready within 45 seconds.');
  }

  async function connect(role) {
    signal.throwIfAborted();
    if (!container) throw localFailure('Disposable PostgreSQL has not started.');
    const child = spawn('docker', [...dockerArgs, 'exec', '-i', '--user', 'postgres', container, 'bash', '-c', bridge], {
      ...dockerOptions, env: dockerEnv(), stdio: ['pipe', 'pipe', 'ignore']
    });
    let bytes = 0;
    const output = new Transform({
      transform(chunk, _encoding, done) {
        bytes += chunk.length;
        if (bytes > 8 * 1024 * 1024) {
          done(Object.assign(new Error('Database output exceeded 8 MiB per session'), { code: 'PGSAFE_OUTPUT' }));
        } else done(null, chunk);
      }
    });
    const stream = Duplex.from({ readable: output, writable: child.stdin });
    stream.setNoDelay = () => {};
    stream.connect = () => queueMicrotask(() => stream.emit('connect'));
    child.stdout.pipe(output);
    child.on('error', error => stream.destroy(error));
    const abort = () => stream.destroy(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    const client = new pg.Client({
      host: '127.0.0.1', port: 5432, user: role === 'admin' ? 'postgres' : 'pgsafe_rehearsal', database: 'postgres', password: 'pgsafe-local-bridge',
      ssl: false, sslnegotiation: 'postgres', enableChannelBinding: false, options: '-c client_encoding=UTF8', stream, application_name: 'pgsafe-' + role,
      connectionTimeoutMillis: 5000
    });
    client.connectionParameters.replication = false;
    client.on('error', () => {});
    client.connection.on('readyForQuery', message => { client.transactionStatus = message.status; });
    stream.once('close', () => {
      signal.removeEventListener('abort', abort);
      child.kill();
      clients.delete(stream);
    });
    clients.add(stream);
    try {
      await client.connect();
      return client;
    } catch (error) {
      stream.destroy();
      throw error;
    }
  }

  async function cleanup() {
    for (const stream of clients) stream.destroy();
    if (!attempted) return;
    if (!container) {
      for (let attempt = 0; attempt < 3 && !container; attempt++) {
        const lookup = await run(['ps', '-aq', '--no-trunc', '--filter', 'name=^/' + name + '$', '--filter', 'label=' + ownerLabel + '=' + id]);
        if (lookup.error) throw localFailure('Could not verify cleanup for ' + name + '.');
        if (lookup.stdout && !/^[a-f0-9]{64}$/.test(lookup.stdout)) throw localFailure('Unexpected disposable container lookup result.');
        if (lookup.stdout) container = lookup.stdout;
        else if (attempt < 2) await delay(250);
      }
      if (!container) return;
    }
    const removed = await run(['rm', '-f', '-v', container], { timeout: 30_000 });
    if (removed.error && !removed.stderr.includes('No such container')) {
      throw localFailure('Could not remove disposable container ' + name + '.');
    }
  }

  return { start, connect, cleanup };
}


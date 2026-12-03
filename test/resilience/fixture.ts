import assert from 'node:assert/strict';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { access, appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createPool, type Database } from '../../src/db.js';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));

export async function until<T>(check: () => Promise<T | false>, description: string, timeout = 10_000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check();
    if (result !== false) return result;
    await delay(25);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

export async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function postgresBin() {
  const candidates = process.env.PG_BIN ? [process.env.PG_BIN] : [
    '/opt/homebrew/opt/postgresql@17/bin', '/usr/lib/postgresql/17/bin', '/usr/lib/postgresql/16/bin',
  ];
  for (const path of candidates) {
    try { await access(join(path, 'initdb')); return path; } catch { /* Try the next installed location. */ }
  }
  throw new Error('Set PG_BIN to the directory containing PostgreSQL initdb, postgres and pg_ctl.');
}

export class PrivatePostgres {
  private constructor(readonly directory: string, readonly bin: string, readonly port: number) {}
  running = false;
  get url() { return `postgresql://wallet@127.0.0.1:${this.port}/postgres`; }
  get data() { return join(this.directory, 'data'); }
  static async create() {
    const instance = new PrivatePostgres(await mkdtemp(join(tmpdir(), 'wallet-crash-')), await postgresBin(), await freePort());
    try {
      await exec(join(instance.bin, 'initdb'), ['-D', instance.data, '-U', 'wallet', '--auth=trust', '--locale=C', '-E', 'UTF8']);
      await appendFile(join(instance.data, 'postgresql.conf'),
        `\nlisten_addresses='127.0.0.1'\nport=${instance.port}\nunix_socket_directories=''\nfsync=on\nsynchronous_commit=on\nfull_page_writes=on\n`);
      await instance.start();
      return instance;
    } catch (error) { await instance.dispose(); throw error; }
  }
  async start() {
    await exec(join(this.bin, 'pg_ctl'), ['-D', this.data, '-l', join(this.directory, 'postgres.log'), '-w', '-t', '20', 'start']);
    this.running = true;
  }
  async stop(mode: 'fast' | 'immediate' = 'fast') {
    if (!this.running) return;
    await exec(join(this.bin, 'pg_ctl'), ['-D', this.data, '-m', mode, '-w', '-t', '20', 'stop']);
    this.running = false;
  }
  async dispose() {
    await this.stop();
    await rm(this.directory, { recursive: true, force: true });
  }
}

export class ApiProcess {
  private constructor(readonly child: ChildProcess, readonly port: number, readonly name: string) {
    child.stdout?.on('data', (data: Buffer) => { this.logs = (this.logs + data.toString()).slice(-30_000); });
    child.stderr?.on('data', (data: Buffer) => { this.logs = (this.logs + data.toString()).slice(-30_000); });
    this.exited = once(child, 'exit');
  }
  logs = '';
  readonly exited: Promise<unknown[]>;
  get url() { return `http://127.0.0.1:${this.port}`; }
  static async start(databaseUrl: string) {
    const port = await freePort();
    const name = `wallet_qa_${port}`;
    const api = new ApiProcess(spawn(process.execPath, ['dist/server.js'], {
      cwd: root, env: { ...process.env, DATABASE_URL: databaseUrl, PORT: String(port), PGAPPNAME: name },
      stdio: ['ignore', 'pipe', 'pipe'],
    }), port, name);
    try {
      await until(async () => {
        if (api.child.exitCode !== null) throw new Error(`API exited during startup: ${api.logs}`);
        try { return (await fetch(`${api.url}/health`, { signal: AbortSignal.timeout(500) })).ok; }
        catch { return false; }
      }, 'API readiness');
      return api;
    } catch (error) { await api.stop('SIGKILL'); throw error; }
  }
  async stop(signal: NodeJS.Signals = 'SIGTERM') {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    this.child.kill(signal);
    const timer = setTimeout(() => this.child.kill('SIGKILL'), 12_000);
    try { await this.exited; } finally { clearTimeout(timer); }
  }
  async request(path: string, body?: Record<string, unknown>, key?: string) {
    const response = await fetch(`${this.url}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15_000),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  }
  async account() {
    const response = await this.request('/accounts', {});
    assert.equal(response.status, 201); return response.body.accountId as string;
  }
}

// A test-only database trigger provides an observable barrier after debit, or
// after both balance updates but before the idempotency result/COMMIT. No sleeps
// are inserted into application code and no external database is ever stopped.
export async function pauseTransaction(pool: Database, source: string, phase: 'debit' | 'before-commit' = 'debit') {
  const control = await pool.connect();
  control.on('error', () => {}); // This private connection is intentionally crashed by some tests.
  await control.query('SELECT pg_advisory_lock(937001)');
  const table = phase === 'debit' ? 'accounts' : 'idempotency_keys';
  const condition = phase === 'debit' ? `NEW.id = '${source}'::uuid AND NEW.balance_paise < OLD.balance_paise`
    : `NEW.account_id = '${source}'::uuid AND NEW.status_code IN (200, 201)`;
  await pool.query(`CREATE FUNCTION qa_pause() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF ${condition} THEN PERFORM pg_advisory_xact_lock(937001); END IF; RETURN NEW; END;
    $$`);
  await pool.query(`CREATE TRIGGER qa_pause AFTER UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION qa_pause()`);
  let released = false;
  return {
    async blocked(api: ApiProcess) {
      return until(async () => {
        const result = await pool.query<{ pid: number }>(
          "SELECT pid FROM pg_stat_activity WHERE application_name = $1 AND wait_event = 'advisory'", [api.name]);
        return result.rows[0]?.pid ?? false;
      }, `transaction paused at ${phase}`);
    },
    async release(dead = false) {
      if (released) return; released = true;
      try { if (!dead) await control.query('SELECT pg_advisory_unlock(937001)'); }
      finally { control.release(dead); }
    },
    async remove() {
      await pool.query(`DROP TRIGGER IF EXISTS qa_pause ON ${table}`);
      await pool.query('DROP FUNCTION IF EXISTS qa_pause()');
    },
  };
}

export function privatePool(url: string) {
  const pool = createPool({ connectionString: url });
  pool.on('error', () => {}); // Backend/cluster termination is deliberate in this fixture.
  return pool;
}

export async function balances(pool: Database, source: string, destination: string) {
  const result = await pool.query<{ id: string; balance_paise: string }>(
    'SELECT id, balance_paise FROM accounts WHERE id = ANY($1::uuid[])', [[source, destination]]);
  return [source, destination].map((id) => BigInt(result.rows.find((row) => row.id === id)!.balance_paise));
}

export async function postgresLog(cluster: PrivatePostgres) {
  return readFile(join(cluster.directory, 'postgres.log'), 'utf8');
}

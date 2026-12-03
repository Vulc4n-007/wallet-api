import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { cpus, platform, arch, totalmem } from 'node:os';
import { buildApp } from '../src/app.js';
import { createPool, migrate } from '../src/db.js';

const count = Number(process.env.BENCHMARK_REQUESTS ?? 1_000);
assert.ok(Number.isInteger(count) && count >= 100 && count <= 100_000, 'BENCHMARK_REQUESTS must be 100..100000');
const soakSeconds = Number(process.env.BENCHMARK_SOAK_SECONDS ?? 0);
assert.ok(Number.isInteger(soakSeconds) && soakSeconds >= 0 && soakSeconds <= 300, 'BENCHMARK_SOAK_SECONDS must be 0..300');
const schema = `bench_${randomUUID().replaceAll('-', '')}`;
const connectionString = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const admin = createPool({ connectionString });
const pool = createPool({ connectionString, options: `-c search_path=${schema}` });
const app = buildApp(pool);
const results: Record<string, unknown>[] = [];

try {
  await admin.query(`CREATE SCHEMA ${schema}`); await migrate(pool);
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address(); assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  async function call(path: string, body?: object, key?: string) {
    const response = await fetch(base + path, { method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20_000) });
    const json = await response.json() as { accountId?: string; transferId?: string };
    assert.ok(response.ok, `Unexpected ${response.status}: ${JSON.stringify(json)}`);
    return json;
  }
  const pairs: [string, string][] = [];
  const expected = new Map<string, bigint>();
  for (let i = 0; i < 32; i++) {
    const a = (await call('/accounts', {})).accountId!;
    const b = (await call('/accounts', {})).accountId!;
    await call(`/accounts/${a}/deposits`, { amountPaise: '1000000000' });
    expected.set(a, 1_000_000_000n); expected.set(b, 0n);
    pairs.push([a, b]);
  }
  const initialTotal = (await pool.query('SELECT sum(balance_paise)::text AS total FROM accounts')).rows[0].total;
  // Warm up the HTTP, serializer and PostgreSQL paths before measuring.
  for (let i = 0; i < 100; i++) await call(`/accounts/${pairs[i % pairs.length]![0]}/balance`);

  async function run(name: string, concurrency: number, mode: 'distributed' | 'hot' | 'duplicate' | 'mixed', seconds = 0) {
    let next = 0; const samples: number[] = []; const ids = new Set<string>();
    const cpu = process.cpuUsage(); const rssBefore = process.memoryUsage().rss;
    const started = performance.now();
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (seconds ? performance.now() - started < seconds * 1000 : next < count) {
        const index = next++; const [a, b] = pairs[mode === 'hot' || mode === 'duplicate' ? 0 : index % pairs.length]!;
        const before = performance.now();
        const response = mode === 'mixed' && index % 5 !== 0
          ? await call(`/accounts/${a}/balance`)
          : await call('/transfers', { fromAccountId: a, toAccountId: b, amountPaise: '1' },
            mode === 'duplicate' ? `duplicate-${name}` : `${name}-${index}`);
        if (response.transferId && !ids.has(response.transferId)) {
          ids.add(response.transferId);
          expected.set(a, expected.get(a)! - 1n); expected.set(b, expected.get(b)! + 1n);
        }
        samples.push(performance.now() - before);
      }
    }));
    const elapsed = performance.now() - started; samples.sort((a, b) => a - b);
    const percentile = (p: number) => Number(samples[Math.ceil(samples.length * p) - 1]!.toFixed(2));
    const cpuUsed = process.cpuUsage(cpu);
    assert.equal((await pool.query('SELECT sum(balance_paise)::text AS total FROM accounts')).rows[0].total, initialTotal);
    assert.equal((await pool.query('SELECT 1 FROM accounts WHERE balance_paise < 0')).rowCount, 0);
    const balances = await pool.query<{ id: string; balance_paise: string }>('SELECT id, balance_paise FROM accounts');
    for (const row of balances.rows) assert.equal(BigInt(row.balance_paise), expected.get(row.id));
    assert.equal(ids.size, mode === 'duplicate' ? 1 : mode === 'mixed' ? Math.ceil(next / 5) : next);
    const result = { name, concurrency, requests: next, errors: 0, uniqueTransfers: ids.size,
      durationMs: Number(elapsed.toFixed(2)), responsesPerSecond: Number((next / elapsed * 1000).toFixed(1)),
      p50Ms: percentile(0.5), p95Ms: percentile(0.95), p99Ms: percentile(0.99), maxMs: percentile(1),
      processRssBeforeMiB: Number((rssBefore / 2 ** 20).toFixed(1)),
      processRssAfterMiB: Number((process.memoryUsage().rss / 2 ** 20).toFixed(1)),
      cpuMilliseconds: Number(((cpuUsed.user + cpuUsed.system) / 1000).toFixed(1)) };
    results.push(result); console.log(JSON.stringify(result));
  }
  for (const concurrency of [1, 10, 50, 100]) await run(`distributed-${concurrency}`, concurrency, 'distributed');
  await run('single-hot-source', 100, 'hot');
  await run('duplicate-stampede', 100, 'duplicate');
  await run('mixed-80-percent-reads', 100, 'mixed');
  if (soakSeconds) await run(`mixed-soak-${soakSeconds}s`, 100, 'mixed', soakSeconds);
  const report = { recordedAt: new Date().toISOString(), environment: {
    node: process.version, platform: platform(), arch: arch(), cpu: cpus()[0]?.model, logicalCpus: cpus().length,
    memoryGiB: Number((totalmem() / 2 ** 30).toFixed(1)), postgres: (await pool.query('SHOW server_version')).rows[0].server_version,
    databasePoolSize: 10, accountPairs: pairs.length,
    durability: (await pool.query("SELECT current_setting('fsync') AS fsync, current_setting('synchronous_commit') AS synchronous_commit, current_setting('full_page_writes') AS full_page_writes")).rows[0],
    methodology: 'Closed-loop HTTP over localhost. Client and API share a Node process; PostgreSQL is separate. Short development benchmark, not a production capacity claim.',
  }, results };
  if (process.env.BENCHMARK_OUTPUT) await writeFile(process.env.BENCHMARK_OUTPUT, JSON.stringify(report, null, 2) + '\n');
} finally {
  await app.close();
  try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
  finally { await admin.end(); }
}

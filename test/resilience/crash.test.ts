import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type ServerResponse } from 'node:http';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { once } from 'node:events';
import { ApiProcess, PrivatePostgres, balances, pauseTransaction, privatePool, postgresLog, until } from './fixture.js';

let cluster: PrivatePostgres;
let pool: ReturnType<typeof privatePool>;
let api: ApiProcess;

before(async () => {
  cluster = await PrivatePostgres.create();
  pool = privatePool(cluster.url);
  api = await ApiProcess.start(cluster.url);
});
beforeEach(async () => {
  if (api.child.exitCode !== null || api.child.signalCode !== null) api = await ApiProcess.start(cluster.url);
});
afterEach(async () => { await api.stop('SIGKILL'); });
after(async () => {
  if (api) await api.stop('SIGKILL');
  if (pool) await pool.end();
  if (cluster) await cluster.dispose();
});

async function pair() {
  const a = await api.account(); const b = await api.account();
  assert.equal((await api.request(`/accounts/${a}/deposits`, { amountPaise: '1000' })).status, 200);
  return [a, b] as const;
}
function body(a: string, b: string) { return { fromAccountId: a, toAccountId: b, amountPaise: '100' }; }
async function noReservation(a: string, key: string) {
  assert.equal((await pool.query('SELECT 1 FROM idempotency_keys WHERE account_id = $1 AND key = $2', [a, key])).rowCount, 0);
}

test('readers see neither partial debit nor dirty balance while a transfer is paused', { timeout: 30_000 }, async () => {
  const [a, b] = await pair(); const gate = await pauseTransaction(pool, a);
  const pending = api.request('/transfers', body(a, b), 'visibility');
  try {
    await gate.blocked(api);
    assert.deepEqual(await balances(pool, a, b), [1000n, 0n]);
    assert.equal((await api.request(`/accounts/${a}/balance`)).body.balancePaise, '1000');
    assert.equal((await api.request(`/accounts/${b}/balance`)).body.balancePaise, '0');
    await noReservation(a, 'visibility');
  } finally { await gate.release(); }
  try {
    assert.equal((await pending).status, 201);
    assert.deepEqual(await balances(pool, a, b), [900n, 100n]);
  } finally { await gate.remove(); }
});

for (const phase of ['debit', 'before-commit'] as const) {
  test(`SIGKILL of API at ${phase} rolls back all money and permits one safe retry`, { timeout: 30_000 }, async () => {
    const [a, b] = await pair(); const key = `kill-${phase}`;
    const gate = await pauseTransaction(pool, a, phase);
    const pending = api.request('/transfers', body(a, b), key).then((response) => ({ response }), (error: unknown) => ({ error }));
    try {
      const pid = await gate.blocked(api);
      assert.deepEqual(await balances(pool, a, b), [1000n, 0n]);
      await api.stop('SIGKILL');
      assert.ok('error' in await pending);
      await gate.release();
      await until(async () => (await pool.query('SELECT 1 FROM pg_stat_activity WHERE pid = $1', [pid])).rowCount === 0, 'orphaned transaction rollback');
      assert.deepEqual(await balances(pool, a, b), [1000n, 0n]);
      await noReservation(a, key);
    } finally { await gate.release(); await gate.remove(); }
    api = await ApiProcess.start(cluster.url);
    const posted = await api.request('/transfers', body(a, b), key);
    assert.equal(posted.status, 201);
    assert.deepEqual(await api.request('/transfers', body(a, b), key), posted);
    assert.deepEqual(await balances(pool, a, b), [900n, 100n]);
  });
}

test('SIGTERM drains an in-flight transfer and preserves its recorded outcome', { timeout: 30_000 }, async () => {
  const [a, b] = await pair(); const gate = await pauseTransaction(pool, a);
  const pending = api.request('/transfers', body(a, b), 'graceful');
  try {
    await gate.blocked(api);
    api.child.kill('SIGTERM');
    await until(async () => {
      try { return (await fetch(`${api.url}/health`, { signal: AbortSignal.timeout(200) })).status === 503; }
      catch { return true; }
    }, 'API stops accepting requests');
    assert.equal(api.child.exitCode, null, 'process must wait for its active request');
    await gate.release();
    const posted = await pending;
    assert.equal(posted.status, 201);
    await until(async () => api.child.exitCode !== null, 'graceful API exit', 5_000);
    const [code, signal] = await api.exited;
    assert.equal(code, 0); assert.equal(signal, null);
    await gate.remove();
    api = await ApiProcess.start(cluster.url);
    assert.deepEqual(await api.request('/transfers', body(a, b), 'graceful'), posted);
    assert.deepEqual(await balances(pool, a, b), [900n, 100n]);
  } finally { await gate.release(); await gate.remove(); }
});

test('SIGKILL during a deposit rolls back its balance and retry credits exactly once', { timeout: 30_000 }, async () => {
  const [a, b] = await pair(); const key = 'interrupted-deposit';
  const gate = await pauseTransaction(pool, a, 'before-commit');
  const pending = api.request(`/accounts/${a}/deposits`, { amountPaise: '37' }, key)
    .then((response) => ({ response }), (error: unknown) => ({ error }));
  try {
    const pid = await gate.blocked(api);
    await api.stop('SIGKILL'); assert.ok('error' in await pending); await gate.release();
    await until(async () => (await pool.query('SELECT 1 FROM pg_stat_activity WHERE pid=$1', [pid])).rowCount === 0, 'deposit rollback');
    assert.deepEqual(await balances(pool, a, b), [1000n, 0n]); await noReservation(a, key);
  } finally { await gate.release(); await gate.remove(); }
  api = await ApiProcess.start(cluster.url);
  const posted = await api.request(`/accounts/${a}/deposits`, { amountPaise: '37' }, key);
  assert.equal(posted.status, 200);
  assert.deepEqual(await api.request(`/accounts/${a}/deposits`, { amountPaise: '37' }, key), posted);
  assert.deepEqual(await balances(pool, a, b), [1037n, 0n]);
});

test('terminating the database backend after debit returns 503 and rolls back', { timeout: 30_000 }, async () => {
  const [a, b] = await pair(); const gate = await pauseTransaction(pool, a);
  const pending = api.request('/transfers', body(a, b), 'backend-kill');
  try {
    const pid = await gate.blocked(api);
    assert.equal((await pool.query('SELECT pg_terminate_backend($1) AS terminated', [pid])).rows[0].terminated, true);
    const response = await pending;
    assert.equal(response.status, 503, JSON.stringify(response));
    assert.deepEqual(await balances(pool, a, b), [1000n, 0n]);
    await noReservation(a, 'backend-kill');
  } finally { await gate.release(); await gate.remove(); }
  assert.equal((await api.request('/transfers', body(a, b), 'backend-kill')).status, 201);
  assert.deepEqual(await balances(pool, a, b), [900n, 100n]);
});

test('PostgreSQL crash shutdown after debit rolls back and the running API recovers', { timeout: 45_000 }, async () => {
  const [a, b] = await pair(); const gate = await pauseTransaction(pool, a);
  const pending = api.request('/transfers', body(a, b), 'database-crash').then((response) => ({ response }), (error: unknown) => ({ error }));
  try {
    await gate.blocked(api);
    await cluster.stop('immediate');
    await gate.release(true);
    const outcome = await pending;
    assert.ok('response' in outcome, 'API should remain alive and return a recoverable error');
    assert.equal(outcome.response.status, 503, JSON.stringify(outcome.response));
    const health = await api.request('/health');
    assert.equal(health.status, 503);
  } finally {
    await gate.release(true);
    if (!cluster.running) await cluster.start();
    await gate.remove();
  }
  await until(async () => (await api.request('/health')).status === 200, 'API database reconnection');
  assert.deepEqual(await balances(pool, a, b), [1000n, 0n]);
  await noReservation(a, 'database-crash');
  assert.equal((await api.request('/transfers', body(a, b), 'database-crash')).status, 201);
  assert.deepEqual(await balances(pool, a, b), [900n, 100n]);
  assert.match(await postgresLog(cluster), /interrupted|redo starts|automatic recovery/);
});

test('acknowledged transfers and replay records survive combined API death and database crash recovery', { timeout: 45_000 }, async () => {
  const [a, b] = await pair();
  const posted = await api.request('/transfers', body(a, b), 'durable');
  assert.equal(posted.status, 201);
  await api.stop('SIGKILL');
  await cluster.stop('immediate');
  await cluster.start();
  api = await ApiProcess.start(cluster.url);
  assert.deepEqual(await balances(pool, a, b), [900n, 100n]);
  assert.deepEqual(await api.request('/transfers', body(a, b), 'durable'), posted);
  assert.deepEqual(await balances(pool, a, b), [900n, 100n]);
});

test('a committed response lost before client acknowledgement replays after API SIGKILL', { timeout: 30_000 }, async () => {
  const [a, b] = await pair();
  let downstream: ServerResponse | undefined;
  let captured: { status: number; body: Record<string, unknown> } | undefined;
  const proxy = createServer((request, response) => {
    downstream = response;
    const upstream = httpRequest(`${api.url}/transfers`, { method: 'POST', headers: request.headers }, (result) => {
      let raw = '';
      result.setEncoding('utf8'); result.on('data', (chunk: string) => { raw += chunk; });
      result.on('end', () => { captured = { status: result.statusCode!, body: JSON.parse(raw) }; });
      // Deliberately withhold the response: the client cannot know it committed.
    });
    upstream.on('error', () => response.destroy());
    request.pipe(upstream);
  });
  proxy.listen(0, '127.0.0.1'); await once(proxy, 'listening');
  const address = proxy.address(); assert.ok(address && typeof address === 'object');
  const pending = fetch(`http://127.0.0.1:${address.port}/transfers`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'lost-response' },
    body: JSON.stringify(body(a, b)), signal: AbortSignal.timeout(15_000),
  }).then(() => 'unexpected-response', () => 'disconnected');
  try {
    const original = await until(async () => captured ?? false, 'committed response at proxy');
    assert.equal(original.status, 201);
    assert.deepEqual(await balances(pool, a, b), [900n, 100n]);
    await api.stop('SIGKILL'); downstream!.destroy();
    assert.equal(await pending, 'disconnected');
    api = await ApiProcess.start(cluster.url);
    assert.deepEqual(await api.request('/transfers', body(a, b), 'lost-response'), original);
    assert.deepEqual(await balances(pool, a, b), [900n, 100n]);
  } finally {
    downstream?.destroy(); proxy.closeAllConnections();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
  }
});

test('a client disconnect during execution can be retried without duplicating money', { timeout: 30_000 }, async () => {
  const [a, b] = await pair(); const gate = await pauseTransaction(pool, a);
  const request = httpRequest(`${api.url}/transfers`, { method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': 'client-disconnect' } });
  request.on('error', () => {});
  request.end(JSON.stringify(body(a, b)));
  try {
    await gate.blocked(api); request.destroy(); await gate.release();
    const retry = await api.request('/transfers', body(a, b), 'client-disconnect');
    assert.equal(retry.status, 201);
    assert.deepEqual(await api.request('/transfers', body(a, b), 'client-disconnect'), retry);
    assert.deepEqual(await balances(pool, a, b), [900n, 100n]);
  } finally { request.destroy(); await gate.release(); await gate.remove(); }
});

test('parallel startup migrations and cross-process duplicate requests share one outcome', { timeout: 30_000 }, async () => {
  const [a, b] = await pair();
  const [second, third] = await Promise.all([ApiProcess.start(cluster.url), ApiProcess.start(cluster.url)]);
  try {
    const responses = await Promise.all(Array.from({ length: 30 }, (_, i) =>
      (i % 2 ? second : third).request('/transfers', body(a, b), 'multi-process')));
    assert.equal(responses[0]!.status, 201);
    for (const response of responses) assert.deepEqual(response, responses[0]);
    assert.deepEqual(await balances(pool, a, b), [900n, 100n]);
  } finally { await Promise.all([second.stop(), third.stop()]); }
});

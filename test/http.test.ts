import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { after, before, test } from 'node:test';
import { buildApp } from '../src/app.js';
import { createPool, migrate } from '../src/db.js';

const schema = `http_${randomUUID().replaceAll('-', '')}`;
const connectionString = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const admin = createPool({ connectionString });
const pool = createPool({ connectionString, options: `-c search_path=${schema}` });
const app = buildApp(pool);
let port: number;
before(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`); await migrate(pool);
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address(); assert.ok(address && typeof address === 'object'); port = address.port;
});
after(async () => {
  await app.close();
  try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
  finally { await admin.end(); }
});

function raw(message: string, timeout = 2_000, trickle = false) {
  return new Promise<string>((resolve, reject) => {
    const socket = connect(port, '127.0.0.1'); let response = '';
    const trickleTimer = trickle ? setInterval(() => socket.write(' '), 1_000) : undefined;
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('HTTP socket did not close within its deadline')); }, timeout);
    socket.on('connect', () => socket.write(message));
    socket.on('data', (data: Buffer) => { response += data.toString(); });
    socket.on('error', (error: NodeJS.ErrnoException) => { if (error.code !== 'ECONNRESET') reject(error); });
    socket.on('close', () => { clearTimeout(timer); clearInterval(trickleTimer); resolve(response); });
  });
}

test('HTTP parser rejects ambiguous request framing and oversized headers before mutation', async () => {
  const requests = [
    'POST /accounts HTTP/1.1\r\nHost: localhost\r\nContent-Length: 2\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}',
    'POST /accounts HTTP/1.1\r\nHost: localhost\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\n\r\n',
    'POST /accounts HTTP/1.1\r\nHost: localhost\r\nContent-Length: -1\r\nConnection: close\r\n\r\n',
    'POST /accounts HTTP/1.1\r\nHost: localhost\r\nContent-Length: nope\r\nConnection: close\r\n\r\n',
  ];
  for (const request of requests) assert.match(await raw(request), /^HTTP\/1\.1 400/);
  const oversized = await raw(`POST /accounts HTTP/1.1\r\nHost: localhost\r\nX-Padding: ${'x'.repeat(32_000)}\r\nConnection: close\r\n\r\n`);
  assert.match(oversized, /^HTTP\/1\.1 431/);
  const chunk = 'x'.repeat(17_000);
  const chunked = await raw(`POST /accounts HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n${chunk.length.toString(16)}\r\n${chunk}\r\n0\r\n\r\n`);
  assert.match(chunked, /^HTTP\/1\.1 413/);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM accounts')).rows[0].n, 0);
});

test('deep nested JSON and prototype payloads stay bounded client errors', async () => {
  const created = await app.inject({ method: 'POST', url: '/accounts' });
  const id = created.json().accountId;
  for (const depth of [10, 100, 1_000, 5_000]) {
    const payload = `{"amountPaise":"1","padding":${'['.repeat(depth)}"__proto__"${']'.repeat(depth)}}`;
    const response = await fetch(`http://127.0.0.1:${port}/accounts/${id}/deposits`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: payload, signal: AbortSignal.timeout(2_000),
    });
    assert.equal(response.status, 400, `nesting depth ${depth}`); await response.text();
  }
  assert.equal((await pool.query('SELECT balance_paise FROM accounts WHERE id=$1', [id])).rows[0].balance_paise, '0');
});

test('idle and trickling incomplete requests are disconnected within a bounded deadline', { timeout: 20_000 }, async () => {
  const started = performance.now();
  const message = 'POST /accounts HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{';
  const results = await Promise.all([raw(message, 18_000), raw(message, 18_000, true)]);
  for (const result of results) assert.ok(result === '' || /^HTTP\/1\.1 (408|400)/.test(result), result);
  assert.ok(performance.now() - started < 18_000);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM accounts')).rows[0].n, 1);
});

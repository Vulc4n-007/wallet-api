import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { buildApp } from '../src/app.js';
import { createPool, migrate } from '../src/db.js';
import { MAX_BALANCE } from '../src/wallet.js';

const schema = `qa_${randomUUID().replaceAll('-', '')}`;
const connectionString = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const admin = createPool({ connectionString });
const options = { connectionString, options: `-c search_path=${schema}`, lock_timeout: 5_000 };
const pool = createPool(options);
const app = buildApp(pool);

before(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`);
  await migrate(pool);
  await app.ready();
});
after(async () => {
  await app.close();
  try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
  finally { await admin.end(); }
});

async function create() {
  const response = await app.inject({ method: 'POST', url: '/accounts' });
  assert.equal(response.statusCode, 201, response.body);
  return response.json<{ accountId: string }>().accountId;
}
async function read(id: string) {
  const response = await app.inject({ method: 'GET', url: `/accounts/${id}/balance` });
  assert.equal(response.statusCode, 200);
  return BigInt(response.json<{ balancePaise: string }>().balancePaise);
}
function fund(id: string, amountPaise: string, key?: string) {
  return app.inject({ method: 'POST', url: `/accounts/${id}/deposits`, payload: { amountPaise },
    headers: key === undefined ? {} : { 'idempotency-key': key } });
}
function send(from: string, to: string, amountPaise: string, key?: string) {
  return app.inject({ method: 'POST', url: '/transfers',
    payload: { fromAccountId: from, toAccountId: to, amountPaise },
    headers: key === undefined ? {} : { 'idempotency-key': key } });
}

test('noncanonical UUIDs are client errors on every account field', async () => {
  const id = await create();
  for (const invalid of [`urn:uuid:${id}`, `{${id}}`, id.replaceAll('-', ''), `${id}\n`, ` ${id}`, `${id} `, `${id}' OR 1=1--`, '../accounts', '0000', null, 42, {}, []]) {
    if (typeof invalid === 'string') {
      const response = await app.inject({ method: 'GET', url: `/accounts/${encodeURIComponent(invalid)}/balance` });
      assert.equal(response.statusCode, 400, JSON.stringify({ invalid, response: response.body }));
    }
    for (const field of ['fromAccountId', 'toAccountId']) {
      const response = await app.inject({ method: 'POST', url: '/transfers',
        payload: { fromAccountId: id, toAccountId: randomUUID(), amountPaise: '1', [field]: invalid } });
      assert.equal(response.statusCode, 400, JSON.stringify({ invalid, field, response: response.body }));
    }
  }
  assert.equal(await read(id), 0n);
});

test('hostile monetary representations are rejected on deposits and transfers', async () => {
  const a = await create(); const b = await create();
  const inputs: unknown[] = [undefined, null, false, true, 1, 1.01, -0, [], {}, { toString: '1' }, ['1'],
    '', '0', '-0', '-1', '+1', '00', '01', '1.0', '.1', '1.', '1e2', '0x10', '0b10', '0o10',
    'NaN', 'Infinity', '1_000', '1,000', '١', '１', '₹1', '1\n', '1\r', '1\r\n', '1\t', '\n1', '1 ', ' 1',
    '\u00a01', '1\u00a0', '1\u200b', '1\u0000', '9'.repeat(100), '1; DROP TABLE accounts', (MAX_BALANCE + 1n).toString()];
  for (const amountPaise of inputs) {
    for (const route of ['deposit', 'transfer']) {
      const response = await app.inject({ method: 'POST',
        url: route === 'deposit' ? `/accounts/${a}/deposits` : '/transfers',
        payload: route === 'deposit' ? { amountPaise } : { fromAccountId: a, toAccountId: b, amountPaise } });
      assert.equal(response.statusCode, 400, `${route}: ${JSON.stringify(amountPaise)}: ${response.body}`);
    }
  }
  assert.equal(await read(a), 0n); assert.equal(await read(b), 0n);
});

test('oversized JSON, nested objects, pollution attempts and mass assignment cannot change data', async () => {
  const id = await create();
  const cases = [
    { raw: JSON.stringify({ amountPaise: '1', padding: 'x'.repeat(17_000) }), status: 413 },
    { raw: '{"amountPaise":"1","__proto__":{"polluted":true}}', status: 400 },
    { raw: '{"amountPaise":"1","constructor":{"prototype":{"polluted":true}}}', status: 400 },
    { raw: JSON.stringify({ amountPaise: { nested: { value: '1' } } }), status: 400 },
    { raw: JSON.stringify({ amountPaise: '1', balance_paise: '999999', id: randomUUID() }), status: 400 },
    { raw: '[{"amountPaise":"1"}]', status: 400 },
    { raw: 'null', status: 400 },
    { raw: '"1"', status: 400 },
    { raw: '{"amountPaise":1e400}', status: 400 },
  ];
  for (const entry of cases) {
    const response = await app.inject({ method: 'POST', url: `/accounts/${id}/deposits`,
      headers: { 'content-type': 'application/json', 'idempotency-key': 'hostile' }, payload: entry.raw });
    assert.equal(response.statusCode, entry.status, response.body);
    assert.equal(response.json().error.code, 'INVALID_REQUEST');
    assert.doesNotMatch(response.body, /node_modules|SELECT |INSERT |UPDATE |postgresql:\/\//);
  }
  assert.equal(({} as { polluted?: boolean }).polluted, undefined);
  assert.equal(await read(id), 0n);
  assert.equal((await pool.query('SELECT 1 FROM idempotency_keys WHERE account_id = $1', [id])).rowCount, 0);
});

test('unsupported content types and methods do not execute deposits', async () => {
  const id = await create();
  for (const contentType of ['text/plain', 'application/x-www-form-urlencoded', 'application/xml', 'multipart/form-data']) {
    const response = await app.inject({ method: 'POST', url: `/accounts/${id}/deposits`,
      headers: { 'content-type': contentType }, payload: '{"amountPaise":"1"}' });
    assert.ok([400, 415].includes(response.statusCode), response.body);
  }
  for (const method of ['GET', 'PUT', 'PATCH', 'DELETE'] as const) {
    const response = await app.inject({ method, url: `/accounts/${id}/deposits` });
    assert.equal(response.statusCode, 404, response.body);
  }
  assert.equal(await read(id), 0n);
});

test('idempotency key boundaries, case, and UUID normalization are deterministic', async () => {
  const id = await create();
  for (const key of ['a', 'k'.repeat(128), 'a.Z_0:-']) assert.equal((await fund(id, '1', key)).statusCode, 200);
  for (const key of ['', 'k'.repeat(129), 'bad key', "'; DROP TABLE accounts;--", '☃']) {
    assert.equal((await fund(id, '100', key)).statusCode, 400, JSON.stringify(key));
  }
  assert.equal((await fund(id, '1', 'Case')).statusCode, 200);
  assert.equal((await fund(id, '1', 'case')).statusCode, 200);
  const first = await fund(id, '2', 'normalized');
  const replay = await fund(id.toUpperCase(), '2', 'normalized');
  assert.deepEqual(replay.json(), first.json());
  assert.equal(await read(id), 7n);
});

test('concurrent conflicting payloads with one key commit exactly one winner', async () => {
  const id = await create();
  const amounts = Array.from({ length: 30 }, (_, i) => String(i + 1));
  const responses = await Promise.all(amounts.map((value) => fund(id, value, 'race')));
  const successful = responses.flatMap((response, index) => response.statusCode === 200 ? [index] : []);
  assert.equal(successful.length, 1);
  for (const response of responses.filter((response) => response.statusCode !== 200)) {
    assert.equal(response.statusCode, 409); assert.equal(response.json().error.code, 'IDEMPOTENCY_CONFLICT');
  }
  assert.equal(await read(id), BigInt(amounts[successful[0]!]!));
});

test('exact-balance transfers, full BIGINT range, and overflow races preserve totals', async () => {
  const a = await create(); const b = await create();
  assert.equal((await fund(a, MAX_BALANCE.toString())).statusCode, 200);
  assert.equal((await send(a, b, MAX_BALANCE.toString())).statusCode, 201);
  assert.equal(await read(a), 0n); assert.equal(await read(b), MAX_BALANCE);
  assert.equal((await send(a, b, '1')).json().error.code, 'INSUFFICIENT_FUNDS');
  assert.equal((await send(b, a, MAX_BALANCE.toString())).statusCode, 201);
  const responses = await Promise.all(Array.from({ length: 25 }, () => fund(a, '1')));
  assert.ok(responses.every((response) => response.statusCode === 409));
  assert.equal(await read(a), MAX_BALANCE);
});

test('a near-limit destination permits only the credits that fit', async () => {
  const a = await create(); const b = await create();
  await fund(a, '100'); await fund(b, (MAX_BALANCE - 10n).toString());
  const responses = await Promise.all(Array.from({ length: 30 }, () => send(a, b, '1')));
  assert.equal(responses.filter((response) => response.statusCode === 201).length, 10);
  assert.equal(responses.filter((response) => response.statusCode === 409).length, 20);
  assert.equal(await read(a), 90n); assert.equal(await read(b), MAX_BALANCE);
});

for (const kind of ['lock', 'statement'] as const) test(`${kind} timeout rolls back the key, then retry succeeds`, async () => {
  const a = await create(); const b = await create(); await fund(a, '100');
  const limited = buildApp(createPool({ ...options,
    lock_timeout: kind === 'lock' ? 100 : 5_000, statement_timeout: kind === 'statement' ? 100 : 10_000 }));
  const blocker = await pool.connect();
  try {
    await blocker.query('BEGIN'); await blocker.query('SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE', [a]);
    const response = await limited.inject({ method: 'POST', url: '/transfers',
      payload: { fromAccountId: a, toAccountId: b, amountPaise: '10' }, headers: { 'idempotency-key': 'locked' } });
    assert.equal(response.statusCode, 503, response.body);
    assert.equal((await admin.query(`SELECT count(*)::int AS n FROM ${schema}.idempotency_keys WHERE account_id = $1 AND key = 'locked'`, [a])).rows[0].n, 0);
  } finally { await blocker.query('ROLLBACK'); blocker.release(); await limited.close(); }
  assert.equal((await send(a, b, '10', 'locked')).statusCode, 201);
  assert.equal(await read(a), 90n); assert.equal(await read(b), 10n);
});

test('connection-pool exhaustion is a bounded 503 and recovers', async () => {
  const smallPool = createPool({ ...options, max: 1, connectionTimeoutMillis: 75 });
  const smallApp = buildApp(smallPool);
  const blocker = await smallPool.connect();
  try {
    try {
      const started = performance.now();
      const response = await smallApp.inject({ method: 'GET', url: '/health' });
      assert.equal(response.statusCode, 503, response.body);
      assert.ok(performance.now() - started < 2_000);
    } finally { blocker.release(); }
    assert.equal((await smallApp.inject({ method: 'GET', url: '/health' })).statusCode, 200);
  } finally { await smallApp.close(); }
});

test('seeded 1000-operation sequential model agrees with every balance and refusal', async () => {
  const ids = await Promise.all(Array.from({ length: 8 }, () => create()));
  const expected = ids.map(() => 0n);
  let seed = 0x54a71e;
  const random = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed >>> 0; };
  for (let i = 0; i < 1_000; i++) {
    const from = random() % ids.length; const to = random() % ids.length;
    const value = BigInt(random() % 200 + 1);
    if (random() % 4 === 0) {
      const response = await fund(ids[from]!, value.toString(), `model-${i}`);
      assert.equal(response.statusCode, 200, response.body); expected[from] = expected[from]! + value;
    } else {
      const response = await send(ids[from]!, ids[to]!, value.toString(), `model-${i}`);
      const status = from === to ? 400 : expected[from]! < value ? 409 : 201;
      assert.equal(response.statusCode, status, `operation ${i}: ${response.body}`);
      if (status === 201) { expected[from] = expected[from]! - value; expected[to] = expected[to]! + value; }
    }
    if (i % 100 === 0) assert.deepEqual(await Promise.all(ids.map(read)), expected);
  }
  assert.deepEqual(await Promise.all(ids.map(read)), expected);
});

test('two application instances conserve money across 500 ring transfers delivered twice', async () => {
  const second = buildApp(createPool({ ...options, lock_timeout: 5_000 }));
  const ids = await Promise.all(Array.from({ length: 10 }, () => create()));
  for (const id of ids) await fund(id, '1000');
  try {
    for (let batch = 0; batch < 10; batch++) {
      const responses = (await Promise.all(Array.from({ length: 50 }, (_, i) => {
        const from = (batch * 50 + i) % ids.length;
        const payload = { fromAccountId: ids[from], toAccountId: ids[(from + 1) % ids.length], amountPaise: '1' };
        const request = { method: 'POST' as const, url: '/transfers', payload,
          headers: { 'idempotency-key': `ring-${batch}-${i}` } };
        return Promise.all([app.inject(request), second.inject(request)]);
      }))).flat();
      for (const response of responses) assert.equal(response.statusCode, 201, response.body);
    }
    const balances = await Promise.all(ids.map(read));
    assert.ok(balances.every((value) => value === 1000n));
    assert.equal(balances.reduce((sum, value) => sum + value, 0n), 10_000n);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM idempotency_keys WHERE account_id = ANY($1::uuid[])', [ids])).rows[0].n, 500);
  } finally { await second.close(); }
});

test('simultaneous funding and spending on one account preserve every update', async () => {
  const a = await create(); const b = await create(); await fund(a, '1000');
  const responses = await Promise.all(Array.from({ length: 100 }, (_, i) =>
    Promise.all([fund(a, '1', `mixed-deposit-${i}`), send(a, b, '3', `mixed-transfer-${i}`)])));
  for (const [deposited, transferred] of responses) {
    assert.equal(deposited.statusCode, 200, deposited.body); assert.equal(transferred.statusCode, 201, transferred.body);
  }
  assert.equal(await read(a), 800n); assert.equal(await read(b), 300n);
});

test('a persisted missing-account refusal remains unchanged after that account is created', async () => {
  const a = await create(); const missing = randomUUID(); await fund(a, '100');
  const refused = await send(a, missing, '10', 'missing-then-created');
  assert.equal(refused.statusCode, 404);
  await pool.query('INSERT INTO accounts (id) VALUES ($1)', [missing]);
  const replay = await send(a, missing, '10', 'missing-then-created');
  assert.equal(replay.statusCode, 404); assert.deepEqual(replay.json(), refused.json());
  assert.equal(await read(a), 100n); assert.equal(await read(missing), 0n);
  assert.equal((await send(a, missing, '10', 'new-attempt')).statusCode, 201);
});

test('a failure at COMMIT rolls back both completed balance writes and the saved response', async () => {
  const a = await create(); const b = await create(); await fund(a, '100');
  await pool.query(`CREATE FUNCTION qa_reject_commit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.id = '${b}'::uuid THEN RAISE EXCEPTION 'injected commit failure'; END IF; RETURN NEW; END;
    $$`);
  await pool.query(`CREATE CONSTRAINT TRIGGER qa_reject_commit AFTER UPDATE ON accounts
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION qa_reject_commit()`);
  try {
    const response = await send(a, b, '10', 'commit-failure');
    assert.equal(response.statusCode, 500);
    assert.equal(response.json().error.code, 'INTERNAL_ERROR');
    assert.equal(await read(a), 100n); assert.equal(await read(b), 0n);
    assert.equal((await pool.query('SELECT 1 FROM idempotency_keys WHERE account_id=$1 AND key=$2', [a, 'commit-failure'])).rowCount, 0);
  } finally {
    await pool.query('DROP TRIGGER qa_reject_commit ON accounts');
    await pool.query('DROP FUNCTION qa_reject_commit()');
  }
  assert.equal((await send(a, b, '10', 'commit-failure')).statusCode, 201);
  assert.equal(await read(a), 90n); assert.equal(await read(b), 10n);
});

test('account creation rejects injection, pollution and supplied identity/balance fields before INSERT', async () => {
  const before = (await pool.query('SELECT count(*)::int AS n FROM accounts')).rows[0].n;
  const payloads = [
    { id: "'; DROP TABLE accounts; --" },
    { accountId: randomUUID() },
    { balancePaise: '999999999' },
    { balance_paise: '999999999' },
    { name: "admin'); SELECT pg_sleep(10); --" },
    { name: '<script>alert(1)</script>' },
    { $where: 'process.exit(1)' },
    { $set: { balance_paise: '999999999' } },
    { sql: 'DELETE FROM accounts' },
    "'; DROP TABLE accounts; --",
    [], null,
  ].map((payload) => JSON.stringify(payload));
  payloads.push('{"__proto__":{"polluted":true}}', '{"constructor":{"prototype":{"polluted":true}}}');
  for (const payload of payloads) {
    const response = await app.inject({ method: 'POST', url: '/accounts',
      headers: { 'content-type': 'application/json' }, payload });
    assert.equal(response.statusCode, 400, response.body);
    assert.equal(response.json().error.code, 'INVALID_REQUEST');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM accounts')).rows[0].n, before);
  }
  assert.equal(({} as { polluted?: boolean }).polluted, undefined);
  const valid = await app.inject({ method: 'POST', url: '/accounts', payload: {} });
  assert.equal(valid.statusCode, 201);
  assert.equal(valid.json().balancePaise, '0');
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM accounts')).rows[0].n, before + 1);
});

test('query strings cannot inject SQL or override account creation and balance inputs', async () => {
  const suppliedId = randomUUID();
  const query = new URLSearchParams({ id: suppliedId, balancePaise: '1000000', sql: "'; DROP TABLE accounts; --" });
  const created = await app.inject({ method: 'POST', url: `/accounts?${query}`, payload: {} });
  assert.equal(created.statusCode, 201);
  assert.notEqual(created.json().accountId, suppliedId);
  assert.equal(created.json().balancePaise, '0');
  const response = await app.inject({ method: 'GET', url: `/accounts/${created.json().accountId}/balance?${query}` });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), created.json());
  assert.equal((await pool.query('SELECT 1 FROM accounts WHERE id=$1', [suppliedId])).rowCount, 0);
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { buildApp } from '../src/app.js';
import { createPool, migrate } from '../src/db.js';
import { MAX_BALANCE } from '../src/wallet.js';

// Every run gets a private schema; these tests never clear application tables.
const schema = `test_${randomUUID().replaceAll('-', '')}`;
const connectionString = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const admin = createPool({ connectionString });
const poolOptions = { connectionString, options: `-c search_path=${schema}` };
const pool = createPool(poolOptions);
const app = buildApp(pool);

before(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`);
  await migrate(pool);
  await app.ready();
});

after(async () => {
  try {
    await app.close();
  } finally {
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await admin.end();
    }
  }
});

async function createAccount() {
  const response = await app.inject({ method: 'POST', url: '/accounts' });
  assert.equal(response.statusCode, 201, response.body);
  const body = response.json<{ accountId: string; balancePaise: string }>();
  assert.equal(body.balancePaise, '0');
  return body.accountId;
}

async function balance(id: string) {
  const response = await app.inject({ method: 'GET', url: `/accounts/${id}/balance` });
  assert.equal(response.statusCode, 200, response.body);
  return BigInt(response.json<{ balancePaise: string }>().balancePaise);
}

function fund(id: string, amountPaise: string, key?: string) {
  return app.inject({
    method: 'POST', url: `/accounts/${id}/deposits`,
    payload: { amountPaise }, headers: key ? { 'idempotency-key': key } : {},
  });
}

function send(fromAccountId: string, toAccountId: string, amountPaise: string, key?: string) {
  return app.inject({
    method: 'POST', url: '/transfers',
    payload: { fromAccountId, toAccountId, amountPaise },
    headers: key ? { 'idempotency-key': key } : {},
  });
}

test('successful transfer debits and credits exactly the requested paise', async () => {
  const source = await createAccount();
  const destination = await createAccount();
  assert.equal((await fund(source, '1000')).statusCode, 200);
  const response = await send(source, destination, '350');
  assert.equal(response.statusCode, 201, response.body);
  assert.deepEqual(response.json(), {
    transferId: response.json().transferId,
    fromAccountId: source, toAccountId: destination, amountPaise: '350',
  });
  assert.equal(await balance(source), 650n);
  assert.equal(await balance(destination), 350n);
});

test('insufficient funds refuses the transfer and leaves both balances unchanged', async () => {
  const source = await createAccount();
  const destination = await createAccount();
  await fund(source, '100');
  await fund(destination, '50');
  const response = await send(source, destination, '101');
  assert.equal(response.statusCode, 409);
  assert.equal(response.json().error.code, 'INSUFFICIENT_FUNDS');
  assert.equal(await balance(source), 100n);
  assert.equal(await balance(destination), 50n);
});

test('concurrent spending cannot overdraw a source or create money', async () => {
  const source = await createAccount();
  const destination = await createAccount();
  await fund(source, '1000');
  const responses = await Promise.all(Array.from({ length: 30 }, () => send(source, destination, '100')));
  assert.equal(responses.filter((response) => response.statusCode === 201).length, 10);
  assert.equal(responses.filter((response) => response.statusCode === 409).length, 20);
  for (const response of responses.filter((response) => response.statusCode === 409)) {
    assert.equal(response.json().error.code, 'INSUFFICIENT_FUNDS');
  }
  const sourceBalance = await balance(source);
  const destinationBalance = await balance(destination);
  assert.equal(sourceBalance, 0n);
  assert.equal(destinationBalance, 1000n);
  assert.equal(sourceBalance + destinationBalance, 1000n);
});

test('opposite-direction concurrent transfers complete without deadlocks or money loss', async () => {
  const a = await createAccount();
  const b = await createAccount();
  await fund(a, '1000');
  await fund(b, '1000');
  const responses = await Promise.all(Array.from({ length: 40 }, (_, i) =>
    i % 2 === 0 ? send(a, b, '10') : send(b, a, '10')));
  for (const response of responses) assert.equal(response.statusCode, 201, response.body);
  assert.equal(await balance(a), 1000n);
  assert.equal(await balance(b), 1000n);
});

test('simultaneous deposits do not lose updates', async () => {
  const account = await createAccount();
  const responses = await Promise.all(Array.from({ length: 20 }, () => fund(account, '7')));
  for (const response of responses) assert.equal(response.statusCode, 200, response.body);
  assert.equal(await balance(account), 140n);
});

test('concurrent duplicate deposits have one effect and replay the original response', async () => {
  const account = await createAccount();
  const responses = await Promise.all(Array.from({ length: 15 }, () => fund(account, '100', 'deposit-1')));
  for (const response of responses) {
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json(), { accountId: account, balancePaise: '100' });
  }
  await fund(account, '50');
  assert.deepEqual((await fund(account, '100', 'deposit-1')).json(), { accountId: account, balancePaise: '100' });
  assert.equal(await balance(account), 150n);
});

test('concurrent duplicate transfers share one transfer ID and debit once', async () => {
  const source = await createAccount();
  const destination = await createAccount();
  await fund(source, '1000');
  const responses = await Promise.all(Array.from({ length: 15 }, () => send(source, destination, '200', 'transfer-1')));
  const first = responses[0]!;
  for (const response of responses) {
    assert.equal(response.statusCode, 201, response.body);
    assert.deepEqual(response.json(), first.json());
  }
  assert.equal(await balance(source), 800n);
  assert.equal(await balance(destination), 200n);
});

test('reusing an idempotency key with a changed amount or destination is a conflict', async () => {
  const source = await createAccount();
  const destination = await createAccount();
  const other = await createAccount();
  assert.equal((await fund(source, '1000', 'fund')).statusCode, 200);
  const changedDeposit = await fund(source, '2000', 'fund');
  assert.equal(changedDeposit.statusCode, 409);
  assert.equal(changedDeposit.json().error.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal((await send(source, destination, '100', 'send')).statusCode, 201);
  for (const response of [await send(source, destination, '101', 'send'), await send(source, other, '100', 'send')]) {
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().error.code, 'IDEMPOTENCY_CONFLICT');
  }
  assert.equal(await balance(source), 900n);
  assert.equal(await balance(destination), 100n);
  assert.equal(await balance(other), 0n);
});

test('idempotency keys are scoped by source account and operation', async () => {
  const a = await createAccount();
  const b = await createAccount();
  assert.equal((await fund(a, '100', 'shared')).statusCode, 200);
  assert.equal((await fund(b, '100', 'shared')).statusCode, 200);
  assert.equal((await send(a, b, '50', 'shared')).statusCode, 201);
  assert.equal(await balance(a), 50n);
  assert.equal(await balance(b), 150n);
});

test('idempotent refusals stay refused even after later funding', async () => {
  const source = await createAccount();
  const destination = await createAccount();
  const first = await send(source, destination, '50', 'refused');
  assert.equal(first.statusCode, 409);
  await fund(source, '100');
  const replay = await send(source, destination, '50', 'refused');
  assert.equal(replay.statusCode, 409);
  assert.deepEqual(replay.json(), first.json());
  assert.equal(await balance(source), 100n);
  assert.equal(await balance(destination), 0n);
});

test('invalid amounts are rejected without coercion or balance changes', async () => {
  const account = await createAccount();
  const destination = await createAccount();
  for (const amountPaise of [0, 1, -1, 1.5, true, null, '', '0', '-1', '1.5', '01', '1e3', ' 1', '9'.repeat(20), (MAX_BALANCE + 1n).toString()]) {
    const depositResponse = await app.inject({
      method: 'POST', url: `/accounts/${account}/deposits`, payload: { amountPaise },
    });
    const transferResponse = await app.inject({
      method: 'POST', url: '/transfers',
      payload: { fromAccountId: account, toAccountId: destination, amountPaise },
    });
    assert.equal(depositResponse.statusCode, 400, JSON.stringify(amountPaise));
    assert.equal(transferResponse.statusCode, 400, JSON.stringify(amountPaise));
  }
  assert.equal(await balance(account), 0n);
  assert.equal(await balance(destination), 0n);
});

test('missing fields, unknown fields, malformed IDs, bad JSON, and invalid keys have consistent errors', async () => {
  const account = await createAccount();
  const requests = [
    { method: 'POST' as const, url: '/accounts', payload: { balancePaise: '100' } },
    { method: 'POST' as const, url: `/accounts/${account}/deposits`, payload: {} },
    { method: 'POST' as const, url: `/accounts/${account}/deposits`, payload: { amountPaise: '1', extra: true } },
    { method: 'POST' as const, url: `/accounts/${account}/deposits`, payload: { amountPaise: '1' }, headers: { 'idempotency-key': 'bad key' } },
    { method: 'POST' as const, url: `/accounts/${account}/deposits`, payload: { amountPaise: '1' }, headers: { 'idempotency-key': 'k'.repeat(129) } },
    { method: 'POST' as const, url: '/transfers', payload: { amountPaise: '1' } },
    { method: 'GET' as const, url: '/accounts/not-a-uuid/balance' },
    { method: 'POST' as const, url: '/accounts', payload: '{', headers: { 'content-type': 'application/json' } },
  ];
  for (const request of requests) {
    const response = await app.inject(request);
    assert.equal(response.statusCode, 400, response.body);
    assert.equal(response.json().error.code, 'INVALID_REQUEST');
  }
  assert.equal(await balance(account), 0n);
});

test('self transfers are refused, including differently cased UUIDs', async () => {
  const account = await createAccount();
  await fund(account, '100');
  const response = await send(account, account.toUpperCase(), '1');
  assert.equal(response.statusCode, 400);
  assert.equal(response.json().error.code, 'INVALID_TRANSFER');
  assert.equal(await balance(account), 100n);
});

test('missing accounts return 404 and cannot debit an existing source', async () => {
  const source = await createAccount();
  const missing = randomUUID();
  await fund(source, '100');
  assert.equal((await app.inject({ method: 'GET', url: `/accounts/${missing}/balance` })).statusCode, 404);
  assert.equal((await fund(missing, '1', 'missing')).statusCode, 404);
  assert.equal((await fund(missing, '1', 'missing')).statusCode, 404);
  assert.equal((await send(source, missing, '10')).statusCode, 404);
  assert.equal((await send(missing, source, '10')).statusCode, 404);
  assert.equal(await balance(source), 100n);
});

test('amounts above the JavaScript safe integer limit remain exact', async () => {
  const source = await createAccount();
  const destination = await createAccount();
  const large = '9007199254740993';
  assert.equal((await fund(source, large)).statusCode, 200);
  assert.equal((await send(source, destination, '1')).statusCode, 201);
  assert.equal(await balance(source), 9007199254740992n);
  assert.equal(await balance(destination), 1n);
});

test('deposit and destination overflow are refused without partial updates', async () => {
  const source = await createAccount();
  const destination = await createAccount();
  await fund(source, '100');
  assert.equal((await fund(destination, MAX_BALANCE.toString())).statusCode, 200);
  const depositResponse = await fund(destination, '1');
  const transferResponse = await send(source, destination, '1');
  for (const response of [depositResponse, transferResponse]) {
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().error.code, 'BALANCE_LIMIT_EXCEEDED');
  }
  assert.equal(await balance(source), 100n);
  assert.equal(await balance(destination), MAX_BALANCE);
});

test('database constraint independently prevents negative balances', async () => {
  const account = await createAccount();
  await assert.rejects(
    pool.query('UPDATE accounts SET balance_paise = -1 WHERE id = $1', [account]),
    (error: unknown) => (error as { code?: string }).code === '23514',
  );
  assert.equal(await balance(account), 0n);
});

test('an unexpected failure after debit rolls back debit and idempotency reservation', async () => {
  const source = await createAccount();
  const destination = await createAccount();
  await fund(source, '100');
  // Force the destination write to fail, after the source UPDATE has executed.
  await pool.query(`CREATE FUNCTION reject_credit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.id = '${destination}'::uuid AND NEW.balance_paise > OLD.balance_paise THEN
        RAISE EXCEPTION 'injected credit failure';
      END IF;
      RETURN NEW;
    END;
  $$`);
  await pool.query('CREATE TRIGGER reject_credit BEFORE UPDATE ON accounts FOR EACH ROW EXECUTE FUNCTION reject_credit()');
  try {
    const response = await send(source, destination, '10', 'rollback');
    assert.equal(response.statusCode, 500);
    assert.deepEqual(response.json(), { error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.' } });
    assert.equal(await balance(source), 100n);
    assert.equal(await balance(destination), 0n);
    const reservation = await pool.query('SELECT 1 FROM idempotency_keys WHERE account_id = $1 AND key = $2', [source, 'rollback']);
    assert.equal(reservation.rowCount, 0);
  } finally {
    await pool.query('DROP TRIGGER reject_credit ON accounts');
    await pool.query('DROP FUNCTION reject_credit()');
  }
  assert.equal((await send(source, destination, '10', 'rollback')).statusCode, 201);
  assert.equal(await balance(source), 90n);
  assert.equal(await balance(destination), 10n);
});

test('balances and idempotency survive a new application instance and migration rerun', async () => {
  const first = buildApp(createPool(poolOptions));
  let account: string;
  try {
    const created = await first.inject({ method: 'POST', url: '/accounts' });
    assert.equal(created.statusCode, 201);
    account = created.json().accountId;
    const funded = await first.inject({
      method: 'POST', url: `/accounts/${account}/deposits`,
      payload: { amountPaise: '123' }, headers: { 'idempotency-key': 'restart' },
    });
    assert.equal(funded.statusCode, 200);
  } finally {
    await first.close();
  }
  const secondPool = createPool(poolOptions);
  const second = buildApp(secondPool);
  try {
    await migrate(secondPool);
    const replay = await second.inject({
      method: 'POST', url: `/accounts/${account!}/deposits`,
      payload: { amountPaise: '123' }, headers: { 'idempotency-key': 'restart' },
    });
    assert.equal(replay.statusCode, 200);
    assert.equal(replay.json().balancePaise, '123');
    assert.equal(await balance(account!), 123n);
  } finally {
    await second.close();
  }
});

test('primary and idempotency indexes match the lookups without redundant indexes', async () => {
  const result = await pool.query<{ tablename: string; indexdef: string }>(
    "SELECT tablename, indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename IN ('accounts', 'idempotency_keys')",
    [schema],
  );
  assert.equal(result.rowCount, 2);
  assert.match(result.rows.find((row) => row.tablename === 'accounts')!.indexdef, /UNIQUE INDEX.*\(id\)/);
  assert.match(result.rows.find((row) => row.tablename === 'idempotency_keys')!.indexdef, /UNIQUE INDEX.*\(account_id, operation, key\)/);
});

test('health checks the database and unknown routes use the common error shape', async () => {
  const health = await app.inject({ method: 'GET', url: '/health' });
  assert.equal(health.statusCode, 200);
  assert.deepEqual(health.json(), { status: 'ok' });
  const missing = await app.inject({ method: 'GET', url: '/unknown' });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.json().error.code, 'NOT_FOUND');
});

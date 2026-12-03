import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { createPool, migrate } from '../src/db.js';

const schema = `index_${randomUUID().replaceAll('-', '')}`;
const connectionString = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const admin = createPool({ connectionString });
const pool = createPool({ connectionString, options: `-c search_path=${schema}` });
before(async () => { await admin.query(`CREATE SCHEMA ${schema}`); await migrate(pool); });
after(async () => {
  await pool.end();
  try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await admin.end(); }
});

test('account and idempotency queries use indexes at 100000 rows', async (context) => {
  await pool.query('INSERT INTO accounts (id) SELECT gen_random_uuid() FROM generate_series(1, 100000)');
  await pool.query(`INSERT INTO idempotency_keys (account_id, operation, key, request_hash, status_code, response_body)
    SELECT id, 'deposit', 'index-check', repeat('a', 64), 200, '{}'::jsonb FROM accounts`);
  await pool.query('ANALYZE accounts'); await pool.query('ANALYZE idempotency_keys');
  const id = (await pool.query('SELECT id FROM accounts LIMIT 1')).rows[0].id as string;
  const queries = [
    ['SELECT id, balance_paise FROM accounts WHERE id = $1', [id]],
    ['SELECT id, balance_paise FROM accounts WHERE id = $1 FOR UPDATE', [id]],
    ['SELECT request_hash, status_code, response_body FROM idempotency_keys WHERE account_id = $1 AND operation = $2 AND key = $3', [id, 'deposit', 'index-check']],
  ] as const;
  for (const [query, parameters] of queries) {
    const result = await pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`, [...parameters]);
    const explanation = result.rows[0]['QUERY PLAN'][0] as { Plan: unknown; 'Execution Time': number };
    assert.match(JSON.stringify(explanation.Plan), /Index (Only )?Scan/);
    assert.doesNotMatch(JSON.stringify(explanation.Plan), /Seq Scan/);
    context.diagnostic(`Indexed lookup execution time: ${explanation['Execution Time']} ms`);
  }
});

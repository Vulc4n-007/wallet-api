import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { transaction, type Database } from './db.js';

export const MAX_BALANCE = 9_223_372_036_854_775_807n;
export type Result = { status: number; body: Record<string, unknown> };
type Account = { id: string; balance_paise: string };

export function failure(status: number, code: string, message: string): Result {
  return { status, body: { error: { code, message } } };
}

export function accountBody(account: Account) {
  return { accountId: account.id, balancePaise: account.balance_paise };
}

export async function mutate(
  pool: Database,
  accountId: string,
  operation: 'deposit' | 'transfer',
  key: string | undefined,
  payload: Record<string, string>,
  work: (client: PoolClient) => Promise<Result>,
): Promise<Result> {
  return transaction(pool, async (client) => {
    if (!key) return work(client);
    const hash = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    // Concurrent inserts with the same unique key wait for the first transaction.
    const inserted = await client.query(
      `INSERT INTO idempotency_keys (account_id, operation, key, request_hash)
       VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING key`,
      [accountId, operation, key, hash],
    );
    if (!inserted.rowCount) {
      const { rows: [saved] } = await client.query<{
        request_hash: string; status_code: number; response_body: Record<string, unknown>;
      }>(
        `SELECT request_hash, status_code, response_body FROM idempotency_keys
         WHERE account_id = $1 AND operation = $2 AND key = $3`,
        [accountId, operation, key],
      );
      if (!saved) throw new Error('Idempotency record disappeared');
      if (saved.request_hash !== hash) {
        return failure(409, 'IDEMPOTENCY_CONFLICT', 'This key was already used for a different request.');
      }
      return { status: saved.status_code, body: saved.response_body };
    }
    const result = await work(client);
    // Domain refusals are remembered too. Unexpected failures roll back everything.
    await client.query(
      `UPDATE idempotency_keys SET status_code = $4, response_body = $5
       WHERE account_id = $1 AND operation = $2 AND key = $3`,
      [accountId, operation, key, result.status, result.body],
    );
    return result;
  });
}

export async function deposit(client: PoolClient, accountId: string, amount: bigint): Promise<Result> {
  const { rows: [account] } = await client.query<Account>(
    'SELECT id, balance_paise FROM accounts WHERE id = $1 FOR UPDATE', [accountId],
  );
  if (!account) return failure(404, 'ACCOUNT_NOT_FOUND', 'Account does not exist.');
  if (BigInt(account.balance_paise) + amount > MAX_BALANCE) {
    return failure(409, 'BALANCE_LIMIT_EXCEEDED', 'The deposit would exceed the maximum balance.');
  }
  const { rows: [updated] } = await client.query<Account>(
    'UPDATE accounts SET balance_paise = balance_paise + $2 WHERE id = $1 RETURNING id, balance_paise',
    [accountId, amount.toString()],
  );
  if (!updated) throw new Error('Locked account disappeared');
  return { status: 200, body: accountBody(updated) };
}

export async function transfer(
  client: PoolClient, from: string, to: string, amount: bigint,
): Promise<Result> {
  // All transfers acquire locks in account-ID order, including opposite transfers.
  const { rows } = await client.query<Account>(
    'SELECT id, balance_paise FROM accounts WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE',
    [[from, to]],
  );
  const source = rows.find((account) => account.id === from);
  const destination = rows.find((account) => account.id === to);
  if (!source || !destination) return failure(404, 'ACCOUNT_NOT_FOUND', 'One or both accounts do not exist.');
  if (BigInt(source.balance_paise) < amount) {
    return failure(409, 'INSUFFICIENT_FUNDS', 'The source account has insufficient funds.');
  }
  if (BigInt(destination.balance_paise) + amount > MAX_BALANCE) {
    return failure(409, 'BALANCE_LIMIT_EXCEEDED', 'The transfer would exceed the destination balance limit.');
  }
  await client.query('UPDATE accounts SET balance_paise = balance_paise - $2 WHERE id = $1', [from, amount.toString()]);
  await client.query('UPDATE accounts SET balance_paise = balance_paise + $2 WHERE id = $1', [to, amount.toString()]);
  return {
    status: 201,
    body: { transferId: randomUUID(), fromAccountId: from, toAccountId: to, amountPaise: amount.toString() },
  };
}

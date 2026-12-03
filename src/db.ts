import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';
import type { PoolClient, PoolConfig } from 'pg';

export function createPool(config: PoolConfig = {}) {
  return new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    max: 10,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 10_000,
    statement_timeout: 10_000,
    lock_timeout: 5_000,
    ...config,
  });
}

export type Database = ReturnType<typeof createPool>;

export async function transaction<T>(pool: Database, work: (client: PoolClient) => Promise<T>) {
  const client = await pool.connect();
  let discard = false;
  // pg-pool handles errors on idle clients, but a checked-out transaction client
  // needs its own listener. A dying backend can emit an error after its query
  // rejects; without this listener Node terminates the entire API process.
  const onConnectionError = () => { discard = true; };
  client.on('error', onConnectionError);
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
    client.off('error', onConnectionError);
  }
}

export async function migrate(pool: Database) {
  const directory = new URL('../migrations/', import.meta.url);
  const files = (await readdir(directory)).filter((name) => name.endsWith('.sql')).sort();
  await transaction(pool, async (client) => {
    // Serialize startup migrations when more than one API instance starts.
    await client.query('SELECT pg_advisory_xact_lock(763118332)');
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY)');
    for (const name of files) {
      const applied = await client.query('SELECT 1 FROM schema_migrations WHERE name = $1', [name]);
      if (applied.rowCount) continue;
      await client.query(await readFile(new URL(name, directory), 'utf8'));
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
    }
  });
}

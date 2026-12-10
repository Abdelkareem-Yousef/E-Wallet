import { Pool, PoolClient, types } from 'pg';
import { config } from '../config';

// Postgres returns BIGINT as a string by default; balances fit safely in a JS number
// up to ~90 trillion dollars in cents, so parse them.
types.setTypeParser(20, (v) => Number(v));

export const pool = new Pool({ connectionString: config.databaseUrl, max: 20 });

/**
 * Runs `fn` inside a single database transaction. Commits if it resolves,
 * rolls back if it throws. All money movement goes through this.
 */
export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

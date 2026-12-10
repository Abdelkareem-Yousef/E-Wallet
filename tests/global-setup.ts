import { Client } from 'pg';

/** Recreates the test database from scratch before the suite runs. */
export default async function setup() {
  const url = new URL(
    process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/wallet_test',
  );
  const dbName = url.pathname.slice(1);
  const admin = new Client({ connectionString: url.toString().replace(`/${dbName}`, '/postgres') });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();

  process.env.DATABASE_URL = url.toString();
  const { migrate } = await import('../src/db/migrate');
  const { pool } = await import('../src/db/pool');
  await migrate();
  await pool.end();
}

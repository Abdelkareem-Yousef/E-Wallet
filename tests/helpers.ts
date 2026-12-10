import crypto from 'crypto';
import request from 'supertest';
import { expect } from 'vitest';
import { pool } from '../src/db/pool';
import { createApp } from '../src/app';

export const app = createApp();

export async function createUser(name = 'Test User') {
  const email = `${name.toLowerCase().replace(/\s+/g, '.')}.${crypto.randomUUID().slice(0, 8)}@test.com`;
  const res = await request(app)
    .post('/api/auth/register')
    .send({ email, fullName: name, password: 'password123' })
    .expect(201);
  return { email, token: res.body.accessToken as string, refreshToken: res.body.refreshToken as string, id: res.body.user.id as string };
}

export const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
export const newKey = () => crypto.randomUUID();

export async function topUp(token: string, amount: number) {
  await request(app).post('/api/wallet/topup/test').set(auth(token)).send({ amount }).expect(201);
}

export async function balanceOf(token: string) {
  const res = await request(app).get('/api/wallet').set(auth(token)).expect(200);
  return res.body.balance as number;
}

export function transfer(token: string, recipientEmail: string, amount: number, key = newKey()) {
  return request(app)
    .post('/api/transfers')
    .set(auth(token))
    .set('Idempotency-Key', key)
    .send({ recipientEmail, amount });
}

/** The core accounting invariants. If these ever fail, money was created or lost. */
export async function expectLedgerConsistent() {
  const { rows: [total] } = await pool.query('SELECT COALESCE(SUM(amount), 0)::bigint AS sum FROM entries');
  expect(total.sum).toBe(0);

  const { rows: mismatched } = await pool.query(`
    SELECT a.id FROM accounts a
    LEFT JOIN entries e ON e.account_id = a.id
    GROUP BY a.id, a.balance
    HAVING a.balance <> COALESCE(SUM(e.amount), 0)`);
  expect(mismatched).toEqual([]);

  const { rows: negative } = await pool.query(`SELECT id FROM accounts WHERE type = 'wallet' AND balance < 0`);
  expect(negative).toEqual([]);
}


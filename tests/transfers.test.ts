import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool';
import { app, auth, balanceOf, createUser, expectLedgerConsistent, newKey, topUp, transfer } from './helpers';

afterAll(() => pool.end());

describe('transfers', () => {
  it('moves money between two wallets', async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    await topUp(alice.token, 10_000);

    const res = await transfer(alice.token, bob.email, 2_550).expect(201);
    expect(res.body.balance).toBe(7_450);
    expect(await balanceOf(alice.token)).toBe(7_450);
    expect(await balanceOf(bob.token)).toBe(2_550);
    await expectLedgerConsistent();
  });

  it('shows the transfer in both histories with the counterparty', async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    await topUp(alice.token, 1_000);
    await transfer(alice.token, bob.email, 300).expect(201);

    const aliceHistory = await request(app).get('/api/wallet/transactions').set(auth(alice.token)).expect(200);
    expect(aliceHistory.body.data[0]).toMatchObject({
      type: 'transfer', amount: -300, direction: 'debit', balanceAfter: 700, counterpartyEmail: bob.email,
    });
    const bobHistory = await request(app).get('/api/wallet/transactions').set(auth(bob.token)).expect(200);
    expect(bobHistory.body.data[0]).toMatchObject({ amount: 300, direction: 'credit', counterpartyEmail: alice.email });
  });

  it('paginates history with a cursor', async () => {
    const alice = await createUser('Alice');
    for (let i = 0; i < 5; i++) await topUp(alice.token, 100);
    const page1 = await request(app).get('/api/wallet/transactions?limit=3').set(auth(alice.token)).expect(200);
    expect(page1.body.data).toHaveLength(3);
    const page2 = await request(app)
      .get(`/api/wallet/transactions?limit=3&before=${page1.body.nextCursor}`)
      .set(auth(alice.token))
      .expect(200);
    expect(page2.body.data).toHaveLength(2);
    expect(page2.body.nextCursor).toBeNull();
  });

  it('rejects transfers larger than the balance', async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    await topUp(alice.token, 500);
    const res = await transfer(alice.token, bob.email, 501);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('INSUFFICIENT_FUNDS');
    expect(await balanceOf(alice.token)).toBe(500);
  });

  it('rejects invalid input', async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    await transfer(alice.token, bob.email, -5).expect(400);
    await transfer(alice.token, bob.email, 10.5).expect(400);
    await transfer(alice.token, alice.email, 10).expect(400);
    await transfer(alice.token, 'nobody@test.com', 10).expect(404);
    await request(app).post('/api/transfers').set(auth(alice.token)).send({ recipientEmail: bob.email, amount: 1 }).expect(400);
  });
});

describe('idempotency', () => {
  it('replays the original response instead of charging twice', async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    await topUp(alice.token, 1_000);
    const key = newKey();

    const first = await transfer(alice.token, bob.email, 400, key).expect(201);
    const retry = await transfer(alice.token, bob.email, 400, key).expect(201);

    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body.transaction.id).toBe(first.body.transaction.id);
    expect(await balanceOf(alice.token)).toBe(600);
  });

  it('charges once when the same request is fired 10 times at once', async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    await topUp(alice.token, 1_000);
    const key = newKey();

    const results = await Promise.all(Array.from({ length: 10 }, () => transfer(alice.token, bob.email, 100, key)));
    expect(results.every((r) => r.status === 201)).toBe(true);
    expect(new Set(results.map((r) => r.body.transaction.id)).size).toBe(1);
    expect(await balanceOf(alice.token)).toBe(900);
  });

  it('rejects reusing a key for a different request', async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    await topUp(alice.token, 1_000);
    const key = newKey();
    await transfer(alice.token, bob.email, 100, key).expect(201);
    const res = await transfer(alice.token, bob.email, 200, key);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('lets a client retry with the same key after a failed transfer', async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    const key = newKey();
    await transfer(alice.token, bob.email, 100, key).expect(422); // no money yet
    await topUp(alice.token, 100);
    await transfer(alice.token, bob.email, 100, key).expect(201);
  });
});

describe('concurrency', () => {
  it('never overspends when 100 transfers race for the same balance', async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    await topUp(alice.token, 10_000); // $100.00

    // 100 transfers of $1.50 = $150 requested, only $100 available.
    const results = await Promise.all(Array.from({ length: 100 }, () => transfer(alice.token, bob.email, 150)));
    const succeeded = results.filter((r) => r.status === 201).length;
    const rejected = results.filter((r) => r.status === 422).length;

    expect(succeeded).toBe(66); // floor(10000 / 150)
    expect(rejected).toBe(34);
    expect(await balanceOf(alice.token)).toBe(10_000 - 66 * 150);
    expect(await balanceOf(bob.token)).toBe(66 * 150);
    await expectLedgerConsistent();
  });

  it('does not deadlock when two users send to each other at the same time', async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    await topUp(alice.token, 5_000);
    await topUp(bob.token, 5_000);

    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        i % 2 === 0 ? transfer(alice.token, bob.email, 10) : transfer(bob.token, alice.email, 10),
      ),
    );
    expect(results.every((r) => r.status === 201)).toBe(true);
    expect(await balanceOf(alice.token)).toBe(5_000);
    expect(await balanceOf(bob.token)).toBe(5_000);
    await expectLedgerConsistent();
  });
});

describe('database guarantees', () => {
  it('refuses to commit an unbalanced transaction', async () => {
    const alice = await createUser('Alice');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [acc] } = await client.query(`SELECT id FROM accounts WHERE user_id = $1`, [alice.id]);
      const { rows: [tx] } = await client.query(`INSERT INTO transactions (type) VALUES ('topup') RETURNING id`);
      await client.query('INSERT INTO entries (transaction_id, account_id, amount, balance_after) VALUES ($1, $2, 100, 100)', [tx.id, acc.id]);
      await expect(client.query('COMMIT')).rejects.toThrow(/unbalanced/);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  });

  it('keeps ledger entries immutable', async () => {
    await expect(pool.query('UPDATE entries SET amount = 1')).rejects.toThrow(/immutable/);
    await expect(pool.query('DELETE FROM entries')).rejects.toThrow(/immutable/);
  });
});

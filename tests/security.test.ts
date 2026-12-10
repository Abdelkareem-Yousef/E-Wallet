import SwaggerParser from '@apidevtools/swagger-parser';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../src/config';
import { pool } from '../src/db/pool';
import { closeRedis } from '../src/infra/redis';
import { resetMemoryRateLimits } from '../src/middleware/rate-limit';
import { OtpMessage, setOtpSender } from '../src/modules/transfers/otp-sender';
import { app, auth, balanceOf, createUser, expectLedgerConsistent, newKey, topUp, transfer } from './helpers';

afterAll(async () => {
  await closeRedis();
  await pool.end();
});

const LARGE = config.otpThresholdCents; // $500 by default: needs an OTP
let sentCodes: OtpMessage[] = [];
beforeEach(() => {
  sentCodes = [];
  setOtpSender({ send: async (m) => void sentCodes.push(m) });
});

const confirm = (token: string, challengeId: string, code: string) =>
  request(app).post('/api/transfers/confirm').set(auth(token)).send({ challengeId, code });

async function auditActions(userId: string) {
  const { rows } = await pool.query('SELECT action FROM audit_logs WHERE user_id = $1 ORDER BY id', [userId]);
  return rows.map((r) => r.action as string);
}

describe('OTP for large transfers', () => {
  it('asks for a code instead of moving money', async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    await topUp(alice.token, LARGE * 2);

    const res = await transfer(alice.token, bob.email, LARGE).expect(202);
    expect(res.body).toMatchObject({ status: 'otp_required' });
    expect(res.body.devCode).toMatch(/^\d{6}$/);
    expect(sentCodes).toHaveLength(1);
    expect(sentCodes[0]).toMatchObject({ email: alice.email, code: res.body.devCode, amount: LARGE });
    expect(await balanceOf(alice.token)).toBe(LARGE * 2);
    expect(await balanceOf(bob.token)).toBe(0);

    // Only a hash of the code is stored.
    const { rows } = await pool.query('SELECT code_hash FROM transfer_challenges WHERE id = $1', [res.body.challengeId]);
    expect(rows[0].code_hash).not.toContain(res.body.devCode);
    expect(rows[0].code_hash).toHaveLength(64);
  });

  it("doesn't send a code when the balance is too low", async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    await topUp(alice.token, LARGE - 1);
    const res = await transfer(alice.token, bob.email, LARGE).expect(422);
    expect(res.body.error.code).toBe('INSUFFICIENT_FUNDS');
    expect(sentCodes).toHaveLength(0);
  });

  it('does not ask for a code below the threshold', async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    await topUp(alice.token, LARGE);
    await transfer(alice.token, bob.email, LARGE - 1).expect(201);
    expect(sentCodes).toHaveLength(0);
  });

  it('moves the money once with the right code, and replays on retry', async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    await topUp(alice.token, LARGE * 2);
    const { challengeId, devCode } = (await transfer(alice.token, bob.email, LARGE).expect(202)).body;

    const first = await confirm(alice.token, challengeId, devCode).expect(201);
    expect(first.body.balance).toBe(LARGE);
    const retry = await confirm(alice.token, challengeId, devCode).expect(201);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body.transaction.id).toBe(first.body.transaction.id);

    expect(await balanceOf(alice.token)).toBe(LARGE);
    expect(await balanceOf(bob.token)).toBe(LARGE);
    const { rows } = await pool.query('SELECT status, transaction_id FROM transfer_challenges WHERE id = $1', [challengeId]);
    expect(rows[0]).toMatchObject({ status: 'confirmed', transaction_id: first.body.transaction.id });
    await expectLedgerConsistent();
  });

  it('retrying the first request returns the same challenge without sending a new code', async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    await topUp(alice.token, LARGE);
    const key = newKey();
    const a = await transfer(alice.token, bob.email, LARGE, key).expect(202);
    const b = await transfer(alice.token, bob.email, LARGE, key).expect(202);
    expect(b.body.challengeId).toBe(a.body.challengeId);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(sentCodes).toHaveLength(1);
  });

  it('counts wrong codes and locks after five', async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    await topUp(alice.token, LARGE);
    const { challengeId, devCode } = (await transfer(alice.token, bob.email, LARGE).expect(202)).body;
    const wrong = devCode === '000000' ? '111111' : '000000';

    const r1 = await confirm(alice.token, challengeId, wrong).expect(400);
    expect(r1.body.error).toMatchObject({ code: 'OTP_INVALID', remainingAttempts: 4 });
    for (let i = 0; i < 3; i++) await confirm(alice.token, challengeId, wrong).expect(400);
    const locked = await confirm(alice.token, challengeId, wrong).expect(403);
    expect(locked.body.error.code).toBe('OTP_LOCKED');

    // Even the right code no longer works.
    await confirm(alice.token, challengeId, devCode).expect(403);
    expect(await balanceOf(bob.token)).toBe(0);
    const actions = await auditActions(alice.id);
    expect(actions.filter((a) => a === 'transfer.otp_failed')).toHaveLength(4);
    expect(actions).toContain('transfer.otp_locked');
  });

  it('rejects an expired code', async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    await topUp(alice.token, LARGE);
    const { challengeId, devCode } = (await transfer(alice.token, bob.email, LARGE).expect(202)).body;
    await pool.query(`UPDATE transfer_challenges SET expires_at = now() - interval '1 second' WHERE id = $1`, [challengeId]);
    const res = await confirm(alice.token, challengeId, devCode).expect(410);
    expect(res.body.error.code).toBe('OTP_EXPIRED');
  });

  it("doesn't let another user confirm someone's transfer", async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    const mallory = await createUser('Mallory');
    await topUp(alice.token, LARGE);
    const { challengeId, devCode } = (await transfer(alice.token, bob.email, LARGE).expect(202)).body;
    await confirm(mallory.token, challengeId, devCode).expect(404);
  });

  it('keeps the challenge open if the money ran out before confirming', async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    await topUp(alice.token, LARGE);
    const { challengeId, devCode } = (await transfer(alice.token, bob.email, LARGE).expect(202)).body;
    await transfer(alice.token, bob.email, 100).expect(201); // now short by $1

    const res = await confirm(alice.token, challengeId, devCode).expect(422);
    expect(res.body.error.code).toBe('INSUFFICIENT_FUNDS');
    await topUp(alice.token, 100);
    await confirm(alice.token, challengeId, devCode).expect(201);
  });

  it('moves the money once when the right code is confirmed 10 times at once', async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    await topUp(alice.token, LARGE * 3);
    const { challengeId, devCode } = (await transfer(alice.token, bob.email, LARGE).expect(202)).body;

    const results = await Promise.all(Array.from({ length: 10 }, () => confirm(alice.token, challengeId, devCode)));
    expect(results.every((r) => r.status === 201)).toBe(true);
    expect(new Set(results.map((r) => r.body.transaction.id)).size).toBe(1);
    expect(await balanceOf(bob.token)).toBe(LARGE);
    await expectLedgerConsistent();
  });

  it('validates the confirm request', async () => {
    const alice = await createUser('Alice');
    await request(app).post('/api/transfers/confirm').set(auth(alice.token)).send({ challengeId: 'nope', code: '12' }).expect(400);
  });
});

describe('audit log', () => {
  it('records logins, failed logins and completed transfers', async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    await request(app).post('/api/auth/login').send({ email: alice.email, password: 'wrong-password' }).expect(401);
    await request(app).post('/api/auth/login').send({ email: alice.email, password: 'password123' }).expect(200);
    await topUp(alice.token, 1_000);
    await transfer(alice.token, bob.email, 400).expect(201);
    await transfer(alice.token, bob.email, 9_999).expect(422); // fails: no audit row for it
    await new Promise((r) => setTimeout(r, 100)); // background writes

    const actions = await auditActions(alice.id);
    expect(actions).toEqual(['auth.register', 'auth.login_failed', 'auth.login', 'transfer.completed']);
  });

  it('records failed logins for unknown emails without a user', async () => {
    const email = `ghost.${Date.now()}@test.com`;
    await request(app).post('/api/auth/login').send({ email, password: 'whatever1' }).expect(401);
    await new Promise((r) => setTimeout(r, 100));
    const { rows } = await pool.query(
      `SELECT user_id FROM audit_logs WHERE action = 'auth.login_failed' AND metadata->>'email' = $1`,
      [email],
    );
    expect(rows).toEqual([{ user_id: null }]);
  });

  it("shows users only their own activity", async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    await topUp(alice.token, 1_000);
    await transfer(alice.token, bob.email, 400).expect(201);

    const mine = await request(app).get('/api/activity').set(auth(alice.token)).expect(200);
    expect(mine.body.data[0]).toMatchObject({ action: 'transfer.completed', metadata: { amount: 400 } });
    const theirs = await request(app).get('/api/activity').set(auth(bob.token)).expect(200);
    expect(theirs.body.data.map((a: { action: string }) => a.action)).toEqual(['auth.register']);
  });

  it('cannot be edited or deleted', async () => {
    await expect(pool.query(`UPDATE audit_logs SET action = 'x'`)).rejects.toThrow(/append-only/);
    await expect(pool.query('DELETE FROM audit_logs')).rejects.toThrow(/append-only/);
  });
});

describe('rate limiting', () => {
  beforeEach(() => {
    config.rateLimitEnabled = true;
    resetMemoryRateLimits();
  });
  afterAll(() => {
    config.rateLimitEnabled = false;
  });

  const login = (email: string) => request(app).post('/api/auth/login').send({ email, password: 'wrong-password' });

  it('blocks the 6th login attempt for an email, with Retry-After', async () => {
    const alice = await createUser('Alice');
    for (let i = 0; i < 5; i++) {
      const res = await login(alice.email).expect(401);
      expect(res.headers['ratelimit-remaining']).toBe(String(4 - i));
    }
    const blocked = await login(alice.email).expect(429);
    expect(blocked.body.error.code).toBe('RATE_LIMITED');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);

    // Correct password is blocked too while limited: that's what stops guessing.
    await request(app).post('/api/auth/login').send({ email: alice.email, password: 'password123' }).expect(429);
    // Another email from the same IP is unaffected.
    const bob = await createUser('Bob');
    await request(app).post('/api/auth/login').send({ email: bob.email, password: 'password123' }).expect(200);

    await new Promise((r) => setTimeout(r, 100));
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM audit_logs WHERE action = 'rate_limit.exceeded' AND metadata->>'limiter' = 'login'`,
    );
    expect(rows[0].n).toBeGreaterThanOrEqual(1);
  });

  it('limits transfers per user, not per IP', async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    // Limits count every request, valid or not: 30 bad requests use up the minute.
    for (let i = 0; i < 30; i++) {
      await request(app).post('/api/transfers').set(auth(alice.token)).send({}).expect(400);
    }
    await request(app).post('/api/transfers').set(auth(alice.token)).send({}).expect(429);
    // Bob (same IP in tests) still has his own allowance.
    await request(app).post('/api/transfers').set(auth(bob.token)).send({}).expect(400);
  });

  describe.skipIf(!process.env.TEST_REDIS_URL)('with Redis (shared across instances)', () => {
    afterAll(async () => {
      config.redisUrl = '';
      await closeRedis();
    });

    it('counts in Redis', async () => {
      config.redisUrl = process.env.TEST_REDIS_URL!;
      const email = `redis.${Date.now()}@test.com`;
      for (let i = 0; i < 5; i++) await login(email).expect(401);
      await login(email).expect(429);
      resetMemoryRateLimits(); // memory is not involved: the count lives in Redis
      await login(email).expect(429);
    });
  });
});

describe('operations', () => {
  it('has liveness and readiness checks', async () => {
    await request(app).get('/health').expect(200, { status: 'ok' });
    const ready = await request(app).get('/health/ready').expect(200);
    expect(ready.body).toEqual({ status: 'ready', checks: { database: 'ok', redis: 'skipped' } });
  });

  it('returns a request id on every response, reusing an incoming one', async () => {
    const res = await request(app).get('/health');
    expect(res.headers['x-request-id']).toMatch(/[0-9a-f-]{36}/);
    const echoed = await request(app).get('/health').set('X-Request-Id', 'trace-123');
    expect(echoed.headers['x-request-id']).toBe('trace-123');
  });

  it('serves a valid OpenAPI spec and Swagger UI', async () => {
    const spec = await request(app).get('/openapi.json').expect(200);
    await expect(SwaggerParser.validate(structuredClone(spec.body))).resolves.toBeTruthy();
    expect(Object.keys(spec.body.paths)).toContain('/api/transfers/confirm');
    const docs = await request(app).get('/docs/').expect(200);
    expect(docs.text).toContain('swagger-ui');
  });
});

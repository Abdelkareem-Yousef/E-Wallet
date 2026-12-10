import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool';
import { app, auth, createUser } from './helpers';

afterAll(() => pool.end());

describe('auth', () => {
  it('registers a user with an empty USD wallet', async () => {
    const user = await createUser('Alice');
    const res = await request(app).get('/api/wallet').set(auth(user.token)).expect(200);
    expect(res.body).toMatchObject({ currency: 'USD', balance: 0 });
  });

  it('rejects a duplicate email', async () => {
    const user = await createUser('Bob');
    const res = await request(app)
      .post('/api/auth/register')
      .send({ email: user.email, fullName: 'Bob Again', password: 'password123' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('EMAIL_TAKEN');
  });

  it('logs in and rejects a wrong password', async () => {
    const user = await createUser('Carol');
    await request(app).post('/api/auth/login').send({ email: user.email, password: 'password123' }).expect(200);
    await request(app).post('/api/auth/login').send({ email: user.email, password: 'wrong-pass' }).expect(401);
  });

  it('requires a valid access token', async () => {
    await request(app).get('/api/wallet').expect(401);
    await request(app).get('/api/wallet').set(auth('garbage')).expect(401);
  });

  it('rotates refresh tokens and revokes all sessions when an old one is reused', async () => {
    const user = await createUser('Dave');
    const first = await request(app).post('/api/auth/refresh').send({ refreshToken: user.refreshToken }).expect(200);
    expect(first.body.refreshToken).not.toBe(user.refreshToken);

    // Reusing the original (now revoked) token looks like theft...
    await request(app).post('/api/auth/refresh').send({ refreshToken: user.refreshToken }).expect(401);
    // ...so the newer token is revoked as well.
    await request(app).post('/api/auth/refresh').send({ refreshToken: first.body.refreshToken }).expect(401);
  });
});

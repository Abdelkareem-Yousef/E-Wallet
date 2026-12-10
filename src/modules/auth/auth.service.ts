import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import jwt, { SignOptions } from 'jsonwebtoken';
import { config } from '../../config';
import { Pool, PoolClient } from 'pg';
import { pool, withTransaction } from '../../db/pool';
import { conflict, unauthorized } from '../../utils/errors';
import { audit, auditInBackground, RequestContext } from '../audit/audit.service';

// Used when the email doesn't exist so login takes the same time either way.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 12);

const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

function signAccessToken(userId: string) {
  return jwt.sign({ sub: userId }, config.jwtAccessSecret, {
    expiresIn: config.accessTokenTtl as SignOptions['expiresIn'],
  });
}

async function issueRefreshToken(userId: string, client: Pool | PoolClient = pool) {
  const token = crypto.randomBytes(48).toString('base64url');
  await client.query(
    `INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
     VALUES ($1, $2, now() + make_interval(days => $3))`,
    [userId, sha256(token), config.refreshTokenDays],
  );
  return token;
}

async function tokensFor(userId: string) {
  return { accessToken: signAccessToken(userId), refreshToken: await issueRefreshToken(userId) };
}

export async function register(input: { email: string; fullName: string; password: string }, ctx?: RequestContext) {
  const passwordHash = await bcrypt.hash(input.password, 12);
  const user = await withTransaction(async (client) => {
    const existing = await client.query('SELECT 1 FROM users WHERE email = $1', [input.email]);
    if (existing.rowCount) throw conflict('EMAIL_TAKEN', 'An account with this email already exists');

    const { rows } = await client.query(
      `INSERT INTO users (email, full_name, password_hash) VALUES ($1, $2, $3)
       RETURNING id, email, full_name AS "fullName"`,
      [input.email, input.fullName, passwordHash],
    );
    // Every user gets a USD wallet on sign-up.
    await client.query(`INSERT INTO accounts (user_id, type) VALUES ($1, 'wallet')`, [rows[0].id]);
    await audit(client, { userId: rows[0].id, action: 'auth.register', ctx });
    return rows[0];
  });
  return { user, ...(await tokensFor(user.id)) };
}

export async function login(email: string, password: string, ctx?: RequestContext) {
  const { rows } = await pool.query(
    `SELECT id, email, full_name AS "fullName", password_hash FROM users WHERE email = $1`,
    [email],
  );
  const user = rows[0];
  // Compare against a dummy hash when the user doesn't exist so response time
  // doesn't reveal which emails are registered.
  const valid = await bcrypt.compare(password, user?.password_hash ?? DUMMY_HASH);
  if (!user || !valid) {
    // Recorded even for unknown emails (with no user id), to spot brute-force attempts.
    auditInBackground({ userId: user?.id ?? null, action: 'auth.login_failed', ctx, metadata: { email } });
    throw unauthorized('Invalid email or password');
  }

  auditInBackground({ userId: user.id, action: 'auth.login', ctx });
  const { password_hash, ...publicUser } = user;
  return { user: publicUser, ...(await tokensFor(user.id)) };
}

/** Rotates a refresh token: the old one is revoked and a new pair is issued. */
export async function refresh(refreshToken: string, ctx?: RequestContext) {
  const result = await withTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT id, user_id, expires_at, revoked_at FROM refresh_tokens
       WHERE token_hash = $1 FOR UPDATE`,
      [sha256(refreshToken)],
    );
    const stored = rows[0];
    if (!stored) throw unauthorized('Invalid refresh token');

    if (stored.revoked_at) {
      // A revoked token being reused suggests it was stolen: revoke every session
      // for this user. We return instead of throwing so this UPDATE is committed.
      await client.query(
        'UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL',
        [stored.user_id],
      );
      await audit(client, { userId: stored.user_id, action: 'auth.refresh_reuse_detected', ctx });
      return { reuseDetected: true as const };
    }
    if (new Date(stored.expires_at) < new Date()) throw unauthorized('Refresh token expired');

    await client.query('UPDATE refresh_tokens SET revoked_at = now() WHERE id = $1', [stored.id]);
    return {
      reuseDetected: false as const,
      accessToken: signAccessToken(stored.user_id),
      refreshToken: await issueRefreshToken(stored.user_id, client),
    };
  });

  if (result.reuseDetected) throw unauthorized('Refresh token reuse detected; please log in again');
  return { accessToken: result.accessToken, refreshToken: result.refreshToken };
}

export async function logout(refreshToken: string, ctx?: RequestContext) {
  const { rows } = await pool.query(
    'UPDATE refresh_tokens SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL RETURNING user_id',
    [sha256(refreshToken)],
  );
  if (rows[0]) auditInBackground({ userId: rows[0].user_id, action: 'auth.logout', ctx });
}

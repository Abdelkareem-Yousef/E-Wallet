import { Request } from 'express';
import { Pool, PoolClient } from 'pg';
import { pool } from '../../db/pool';
import { logger } from '../../logger';

export type AuditAction =
  | 'auth.register'
  | 'auth.login'
  | 'auth.login_failed'
  | 'auth.logout'
  | 'auth.refresh_reuse_detected'
  | 'transfer.completed'
  | 'transfer.otp_requested'
  | 'transfer.otp_failed'
  | 'transfer.otp_locked'
  | 'topup.created'
  | 'topup.succeeded'
  | 'topup.failed'
  | 'rate_limit.exceeded';

/** Who made the request: kept with each audit row. */
export interface RequestContext {
  ip?: string;
  userAgent?: string;
}

export const requestContext = (req: Request): RequestContext => ({
  ip: req.ip,
  userAgent: req.get('user-agent')?.slice(0, 300),
});

/**
 * Writes one audit row. Pass the transaction's client for money events, so the
 * row commits or rolls back together with the action it describes.
 */
export async function audit(
  db: Pool | PoolClient,
  entry: { userId?: string | null; action: AuditAction; ctx?: RequestContext; metadata?: Record<string, unknown> },
) {
  await db.query(
    'INSERT INTO audit_logs (user_id, action, ip, user_agent, metadata) VALUES ($1, $2, $3, $4, $5)',
    [entry.userId ?? null, entry.action, entry.ctx?.ip ?? null, entry.ctx?.userAgent ?? null, JSON.stringify(entry.metadata ?? {})],
  );
}

/**
 * For events that aren't part of a transaction (failed logins, rate-limit hits):
 * never let a logging problem break the request itself.
 */
export function auditInBackground(entry: Parameters<typeof audit>[1]) {
  audit(pool, entry).catch((err) => logger.error({ err, action: entry.action }, 'audit write failed'));
}

/** A user's own security activity, newest first. */
export async function listActivity(userId: string, limit: number) {
  const { rows } = await pool.query(
    `SELECT id, action, ip, user_agent AS "userAgent", metadata, created_at AS "createdAt"
     FROM audit_logs WHERE user_id = $1 ORDER BY id DESC LIMIT $2`,
    [userId, limit],
  );
  return rows;
}

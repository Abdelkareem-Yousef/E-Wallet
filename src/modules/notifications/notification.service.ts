import { PoolClient } from 'pg';
import { pool } from '../../db/pool';
import { Notification } from '../../events/bus';

const fields = `id, user_id AS "userId", type, data, read_at AS "readAt", created_at AS "createdAt"`;

/** Must be called inside the same DB transaction as the event it describes. */
export async function createNotification(
  client: PoolClient,
  userId: string,
  type: Notification['type'],
  data: Record<string, unknown>,
): Promise<Notification> {
  const { rows } = await client.query(
    `INSERT INTO notifications (user_id, type, data) VALUES ($1, $2, $3) RETURNING ${fields}`,
    [userId, type, JSON.stringify(data)],
  );
  return rows[0];
}

export async function listNotifications(userId: string, opts: { limit: number; before?: number; unreadOnly: boolean }) {
  const { rows } = await pool.query(
    `SELECT ${fields} FROM notifications
     WHERE user_id = $1 AND ($2::bigint IS NULL OR id < $2) AND (NOT $3 OR read_at IS NULL)
     ORDER BY id DESC LIMIT $4`,
    [userId, opts.before ?? null, opts.unreadOnly, opts.limit],
  );
  return { data: rows, nextCursor: rows.length === opts.limit ? rows[rows.length - 1].id : null };
}

export async function unreadCount(userId: string): Promise<number> {
  const { rows } = await pool.query(
    'SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL',
    [userId],
  );
  return rows[0].n;
}

/** Marks the given notifications (or all, if ids is omitted) as read. Returns how many changed. */
export async function markRead(userId: string, ids?: number[]): Promise<number> {
  const { rowCount } = await pool.query(
    `UPDATE notifications SET read_at = now()
     WHERE user_id = $1 AND read_at IS NULL AND ($2::bigint[] IS NULL OR id = ANY($2))`,
    [userId, ids ?? null],
  );
  return rowCount ?? 0;
}

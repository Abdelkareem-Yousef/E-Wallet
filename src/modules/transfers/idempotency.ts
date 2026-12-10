import crypto from 'crypto';
import { PoolClient } from 'pg';
import { unprocessable } from '../../utils/errors';

export interface StoredResponse {
  status: number;
  body: unknown;
}

export const hashRequest = (body: unknown) =>
  crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');

/**
 * Claims an idempotency key inside the current DB transaction.
 *
 * - First request: inserts the key and returns null, so the caller does the work.
 * - Retry after success: returns the stored response, so no money moves twice.
 * - Two identical requests at the same moment: the second INSERT waits on the
 *   first one's row lock, then sees the committed response and replays it.
 * - Same key, different body: rejected, because it's almost certainly a client bug.
 *
 * Because the key is saved in the same transaction as the ledger entries, a
 * failed transfer rolls the key back too, and the client can safely retry.
 */
export async function claimKey(
  client: PoolClient,
  userId: string,
  key: string,
  requestHash: string,
): Promise<StoredResponse | null> {
  const inserted = await client.query(
    `INSERT INTO idempotency_keys (user_id, key, request_hash) VALUES ($1, $2, $3)
     ON CONFLICT (user_id, key) DO NOTHING`,
    [userId, key, requestHash],
  );
  if (inserted.rowCount === 1) return null;

  const { rows } = await client.query(
    'SELECT request_hash, response_status, response_body FROM idempotency_keys WHERE user_id = $1 AND key = $2',
    [userId, key],
  );
  const existing = rows[0];
  if (existing.request_hash !== requestHash) {
    throw unprocessable('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used for a different request');
  }
  return { status: existing.response_status, body: existing.response_body };
}

export async function saveResponse(
  client: PoolClient,
  userId: string,
  key: string,
  response: StoredResponse,
) {
  await client.query(
    'UPDATE idempotency_keys SET response_status = $3, response_body = $4 WHERE user_id = $1 AND key = $2',
    [userId, key, response.status, JSON.stringify(response.body)],
  );
}

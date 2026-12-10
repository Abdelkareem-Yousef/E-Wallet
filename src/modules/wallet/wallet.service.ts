import { PoolClient } from 'pg';
import { pool, withTransaction } from '../../db/pool';
import { notFound } from '../../utils/errors';
import { postTransaction } from './ledger';

export async function getWalletAccount(userId: string, client: PoolClient | typeof pool = pool) {
  const { rows } = await client.query(
    `SELECT id, currency, balance, created_at AS "createdAt"
     FROM accounts WHERE user_id = $1 AND type = 'wallet' AND currency = 'USD'`,
    [userId],
  );
  if (!rows[0]) throw notFound('Wallet not found');
  return rows[0] as { id: string; currency: string; balance: number; createdAt: Date };
}

export async function getSystemAccountId(code: string, client: PoolClient) {
  const { rows } = await client.query('SELECT id FROM accounts WHERE code = $1', [code]);
  if (!rows[0]) throw new Error(`System account ${code} is missing; run migrations`);
  return rows[0].id as string;
}

/** Paginated history, newest first. `before` is the entry id cursor from the previous page. */
export async function listTransactions(userId: string, limit: number, before?: number) {
  const wallet = await getWalletAccount(userId);
  const { rows } = await pool.query(
    `SELECT e.id AS cursor, t.id, t.type, t.status, t.description,
            e.amount, e.balance_after AS "balanceAfter", t.created_at AS "createdAt",
            cp_user.email AS "counterpartyEmail", cp_user.full_name AS "counterpartyName"
     FROM entries e
     JOIN transactions t ON t.id = e.transaction_id
     LEFT JOIN entries cp ON cp.transaction_id = t.id AND cp.account_id <> e.account_id
     LEFT JOIN accounts cp_acc ON cp_acc.id = cp.account_id
     LEFT JOIN users cp_user ON cp_user.id = cp_acc.user_id
     WHERE e.account_id = $1 AND ($2::bigint IS NULL OR e.id < $2)
     ORDER BY e.id DESC
     LIMIT $3`,
    [wallet.id, before ?? null, limit],
  );
  const nextCursor = rows.length === limit ? rows[rows.length - 1].cursor : null;
  return {
    data: rows.map(({ cursor, ...r }) => ({
      ...r,
      direction: r.amount < 0 ? 'debit' : 'credit',
    })),
    nextCursor,
  };
}

/**
 * Development-only top-up so you can test transfers before Stripe exists.
 * In phase 2 this is replaced by a Stripe webhook that calls the same ledger code.
 */
export async function devTopUp(userId: string, amount: number) {
  return withTransaction(async (client) => {
    const wallet = await getWalletAccount(userId, client);
    const external = await getSystemAccountId('external:topups', client);
    const tx = await postTransaction(client, {
      type: 'topup',
      description: 'Test top-up',
      initiatedBy: userId,
      legs: [
        { accountId: external, amount: -amount },
        { accountId: wallet.id, amount },
      ],
    });
    const updated = await getWalletAccount(userId, client);
    return { transaction: tx, balance: updated.balance };
  });
}

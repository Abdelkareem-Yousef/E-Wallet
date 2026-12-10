import { PoolClient } from 'pg';
import { badRequest, notFound, unprocessable } from '../../utils/errors';

export interface LedgerLeg {
  accountId: string;
  amount: number; // minor units; negative = debit, positive = credit
}

export interface PostInput {
  type: 'transfer' | 'topup';
  description?: string;
  initiatedBy?: string;
  legs: LedgerLeg[];
}

/**
 * Records one balanced, atomic money movement. Must run inside a DB transaction.
 *
 * 1. Validates the legs sum to zero (double entry).
 * 2. Locks every account involved with SELECT ... FOR UPDATE, always in the
 *    same (id) order, so two concurrent transfers A->B and B->A can't deadlock.
 * 3. Checks wallets have enough money while holding the lock, so concurrent
 *    requests can't both spend the same balance.
 * 4. Writes the transaction, the entries, and the new cached balances.
 */
export async function postTransaction(client: PoolClient, input: PostInput) {
  const { legs } = input;
  if (legs.length < 2) throw badRequest('INVALID_LEDGER', 'A transaction needs at least two legs');
  if (legs.some((l) => !Number.isSafeInteger(l.amount) || l.amount === 0)) {
    throw badRequest('INVALID_AMOUNT', 'Amounts must be non-zero integers (minor units)');
  }
  if (legs.reduce((sum, l) => sum + l.amount, 0) !== 0) {
    throw badRequest('INVALID_LEDGER', 'Ledger legs must sum to zero');
  }

  const ids = [...new Set(legs.map((l) => l.accountId))].sort();
  const { rows: accounts } = await client.query<{
    id: string; type: string; currency: string; balance: number;
  }>(
    'SELECT id, type, currency, balance FROM accounts WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE',
    [ids],
  );
  if (accounts.length !== ids.length) throw notFound('Account not found');
  if (new Set(accounts.map((a) => a.currency)).size > 1) {
    throw unprocessable('CURRENCY_MISMATCH', 'All accounts in a transaction must share a currency');
  }

  const byId = new Map(accounts.map((a) => [a.id, { ...a }]));
  for (const leg of legs) {
    const account = byId.get(leg.accountId)!;
    account.balance += leg.amount;
    if (account.type === 'wallet' && account.balance < 0) {
      throw unprocessable('INSUFFICIENT_FUNDS', 'Insufficient balance');
    }
  }

  const { rows: [tx] } = await client.query(
    `INSERT INTO transactions (type, description, initiated_by)
     VALUES ($1, $2, $3) RETURNING id, type, status, description, created_at AS "createdAt"`,
    [input.type, input.description ?? null, input.initiatedBy ?? null],
  );

  // Track running balance per account so balance_after is right even if an
  // account appears in more than one leg.
  const running = new Map(accounts.map((a) => [a.id, a.balance]));
  for (const leg of legs) {
    const after = running.get(leg.accountId)! + leg.amount;
    running.set(leg.accountId, after);
    await client.query(
      'INSERT INTO entries (transaction_id, account_id, amount, balance_after) VALUES ($1, $2, $3, $4)',
      [tx.id, leg.accountId, leg.amount, after],
    );
  }
  for (const [id, balance] of running) {
    await client.query('UPDATE accounts SET balance = $2 WHERE id = $1', [id, balance]);
  }

  return tx as { id: string; type: string; status: string; description: string | null; createdAt: Date };
}

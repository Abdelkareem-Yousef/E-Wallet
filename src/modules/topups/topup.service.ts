import { PoolClient } from 'pg';
import { pool, withTransaction } from '../../db/pool';
import { Notification } from '../../events/bus';
import { createNotification } from '../notifications/notification.service';
import { logger } from '../../logger';
import { notFound } from '../../utils/errors';
import { audit, RequestContext } from '../audit/audit.service';
import { claimKey, hashRequest, saveResponse, StoredResponse } from '../transfers/idempotency';
import { postTransaction } from '../wallet/ledger';
import { getSystemAccountId, getWalletAccount } from '../wallet/wallet.service';
import { paymentProvider } from './payment-provider';

const publicFields = `id, amount, currency, status, failure_reason AS "failureReason",
  transaction_id AS "transactionId", created_at AS "createdAt", updated_at AS "updatedAt"`;

/**
 * Step 1 of a top-up: create a pending top-up and a Stripe PaymentIntent.
 * The frontend uses the returned clientSecret with Stripe.js to collect the card.
 * No money is credited here — that only happens when the webhook confirms payment.
 *
 * Trade-off: the Stripe call happens while the DB transaction is open. That keeps
 * the idempotency logic simple (a failed Stripe call rolls everything back and the
 * client just retries), at the cost of holding one connection for a few hundred ms.
 */
export async function createTopUp(
  userId: string,
  idempotencyKey: string,
  amount: number,
  ctx?: RequestContext,
): Promise<StoredResponse & { replayed: boolean }> {
  return withTransaction(async (client) => {
    const previous = await claimKey(client, userId, `topup:${idempotencyKey}`, hashRequest({ amount }));
    if (previous) return { ...previous, replayed: true };

    const wallet = await getWalletAccount(userId, client);
    const { rows: [topup] } = await client.query(
      `INSERT INTO topups (user_id, account_id, amount, currency) VALUES ($1, $2, $3, $4) RETURNING id`,
      [userId, wallet.id, amount, wallet.currency],
    );

    const intent = await paymentProvider().createPaymentIntent({
      amount,
      currency: wallet.currency,
      metadata: { topupId: topup.id, userId },
      idempotencyKey: `topup-${topup.id}`,
    });

    const { rows: [saved] } = await client.query(
      `UPDATE topups SET provider_payment_id = $2, client_secret = $3, updated_at = now()
       WHERE id = $1 RETURNING ${publicFields}`,
      [topup.id, intent.id, intent.clientSecret],
    );

    await audit(client, { userId, action: 'topup.created', ctx, metadata: { topupId: topup.id, amount } });
    const response: StoredResponse = { status: 201, body: { ...saved, clientSecret: intent.clientSecret } };
    await saveResponse(client, userId, `topup:${idempotencyKey}`, response);
    return { ...response, replayed: false };
  });
}

export async function getTopUp(userId: string, topupId: string) {
  const { rows } = await pool.query(`SELECT ${publicFields} FROM topups WHERE id = $1 AND user_id = $2`, [
    topupId,
    userId,
  ]);
  if (!rows[0]) throw notFound('Top-up not found');
  return rows[0];
}

export async function listTopUps(userId: string, limit: number) {
  const { rows } = await pool.query(
    `SELECT ${publicFields} FROM topups WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [userId, limit],
  );
  return rows;
}

export type TopUpOutcome =
  | {
      result: 'credited';
      topupId: string;
      userId: string;
      amount: number;
      transactionId: string;
      balance: number;
      notification: Notification;
    }
  | { result: 'failed'; topupId: string; userId: string; reason: string; notification: Notification }
  | { result: 'already_processed' | 'unknown_payment'; topupId?: string };

/**
 * Step 2 (called from the webhook): the payment succeeded, so credit the wallet.
 * Locks the top-up row so two deliveries of the same event can't both credit it.
 */
export async function markTopUpSucceeded(
  client: PoolClient,
  payment: { paymentIntentId: string; amountReceived: number; currency: string },
): Promise<TopUpOutcome> {
  const { rows } = await client.query(
    `SELECT id, user_id, account_id, amount, currency, status FROM topups
     WHERE provider_payment_id = $1 FOR UPDATE`,
    [payment.paymentIntentId],
  );
  const topup = rows[0];
  if (!topup) return { result: 'unknown_payment' };
  if (topup.status === 'succeeded') return { result: 'already_processed', topupId: topup.id };

  // Never trust that the paid amount matches what we expected; check it.
  if (payment.amountReceived !== topup.amount || payment.currency.toUpperCase() !== topup.currency) {
    const reason = `Amount mismatch: expected ${topup.amount} ${topup.currency}, received ${payment.amountReceived} ${payment.currency.toUpperCase()}`;
    await client.query(
      `UPDATE topups SET status = 'failed', failure_reason = $2, updated_at = now() WHERE id = $1`,
      [topup.id, reason],
    );
    logger.error({ topupId: topup.id, reason }, 'top-up amount mismatch, needs manual review');
    await audit(client, { userId: topup.user_id, action: 'topup.failed', metadata: { topupId: topup.id, reason } });
    const notification = await createNotification(client, topup.user_id, 'topup.failed', {
      topupId: topup.id,
      amount: topup.amount,
      reason: 'Payment could not be verified. Our team will review it.',
    });
    return { result: 'failed', topupId: topup.id, userId: topup.user_id, reason, notification };
  }

  const external = await getSystemAccountId('external:topups', client);
  const tx = await postTransaction(client, {
    type: 'topup',
    description: 'Card top-up',
    initiatedBy: topup.user_id,
    legs: [
      { accountId: external, amount: -topup.amount },
      { accountId: topup.account_id, amount: topup.amount },
    ],
  });
  await client.query(
    `UPDATE topups SET status = 'succeeded', transaction_id = $2, failure_reason = NULL, updated_at = now()
     WHERE id = $1`,
    [topup.id, tx.id],
  );
  await audit(client, {
    userId: topup.user_id,
    action: 'topup.succeeded',
    metadata: { topupId: topup.id, amount: topup.amount, transactionId: tx.id },
  });
  const { rows: [account] } = await client.query('SELECT balance FROM accounts WHERE id = $1', [topup.account_id]);
  const notification = await createNotification(client, topup.user_id, 'topup.succeeded', {
    topupId: topup.id,
    transactionId: tx.id,
    amount: topup.amount,
  });
  return {
    result: 'credited',
    topupId: topup.id,
    userId: topup.user_id,
    amount: topup.amount,
    transactionId: tx.id,
    balance: account.balance,
    notification,
  };
}

/**
 * The payment attempt failed (declined card, etc.). Nothing is credited.
 * This isn't final: Stripe lets the user retry the same PaymentIntent with another
 * card, and a later payment_intent.succeeded will still credit the top-up.
 */
export async function markTopUpFailed(
  client: PoolClient,
  paymentIntentId: string,
  reason: string,
): Promise<TopUpOutcome> {
  const { rows } = await client.query(
    `UPDATE topups SET status = 'failed', failure_reason = $2, updated_at = now()
     WHERE provider_payment_id = $1 AND status = 'pending'
     RETURNING id, user_id, amount`,
    [paymentIntentId, reason],
  );
  if (!rows[0]) return { result: 'already_processed' };
  await audit(client, { userId: rows[0].user_id, action: 'topup.failed', metadata: { topupId: rows[0].id, reason } });
  const notification = await createNotification(client, rows[0].user_id, 'topup.failed', {
    topupId: rows[0].id,
    amount: rows[0].amount,
    reason,
  });
  return { result: 'failed', topupId: rows[0].id, userId: rows[0].user_id, reason, notification };
}


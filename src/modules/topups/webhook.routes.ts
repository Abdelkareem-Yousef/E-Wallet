import express, { Router } from 'express';
import Stripe from 'stripe';
import { config } from '../../config';
import { withTransaction } from '../../db/pool';
import { bus } from '../../events/bus';
import { logger } from '../../logger';
import { markTopUpFailed, markTopUpSucceeded, TopUpOutcome } from './topup.service';

/**
 * Stripe calls this endpoint when a payment succeeds or fails.
 *
 * - The body must stay raw: the signature is computed over the exact bytes Stripe
 *   sent, so this router is mounted BEFORE express.json().
 * - Anyone can POST to a public URL, so every request's signature is verified with
 *   the webhook secret. Unsigned or tampered requests get 400 and change nothing.
 * - The event id is recorded in the same DB transaction as its effects, so a
 *   redelivered event is ignored, and a failure rolls back both (Stripe retries).
 */
export const webhookRouter = Router();

// Only used for its signature helpers, which need no API key or network.
const stripeWebhooks = new Stripe('sk_unused_for_webhook_verification').webhooks;

webhookRouter.post('/stripe', express.raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
  const signature = req.header('stripe-signature');
  if (!signature || !config.stripeWebhookSecret) {
    return res.status(400).json({ error: { code: 'INVALID_SIGNATURE', message: 'Missing signature' } });
  }

  let event: Stripe.Event;
  try {
    event = stripeWebhooks.constructEvent(req.body, signature, config.stripeWebhookSecret);
  } catch {
    return res.status(400).json({ error: { code: 'INVALID_SIGNATURE', message: 'Signature verification failed' } });
  }

  const outcome = await withTransaction(async (client): Promise<TopUpOutcome | 'duplicate' | 'ignored'> => {
    const fresh = await client.query(
      `INSERT INTO webhook_events (id, type) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`,
      [event.id, event.type],
    );
    if (fresh.rowCount === 0) return 'duplicate';

    switch (event.type) {
      case 'payment_intent.succeeded': {
        const intent = event.data.object;
        return markTopUpSucceeded(client, {
          paymentIntentId: intent.id,
          amountReceived: intent.amount_received,
          currency: intent.currency,
        });
      }
      case 'payment_intent.payment_failed': {
        const intent = event.data.object;
        return markTopUpFailed(client, intent.id, intent.last_payment_error?.message ?? 'Payment failed');
      }
      default:
        return 'ignored'; // Other event types are acknowledged so Stripe stops sending them.
    }
  });

  if (typeof outcome === 'object') {
    if (outcome.result === 'unknown_payment') {
      logger.warn({ eventId: event.id }, 'webhook for unknown PaymentIntent, ignoring');
    }
    // Published after COMMIT so users are never told about a credit that rolled back.
    if (outcome.result === 'credited') {
      bus.publish('notification', outcome.notification);
      bus.publish('balance.updated', {
        userId: outcome.userId,
        balance: outcome.balance,
        transactionId: outcome.transactionId,
      });
    } else if (outcome.result === 'failed') {
      bus.publish('notification', outcome.notification);
    }
  }

  // Any 2xx tells Stripe "received". Thrown errors become 500, and Stripe retries.
  res.json({ received: true, outcome: typeof outcome === 'object' ? outcome.result : outcome });
});

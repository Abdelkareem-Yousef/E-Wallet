import crypto from 'crypto';
import Stripe from 'stripe';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool';
import { PaymentProvider, setPaymentProvider } from '../src/modules/topups/payment-provider';
import { app, auth, balanceOf, createUser, expectLedgerConsistent, newKey } from './helpers';

afterAll(() => pool.end());

const WEBHOOK_SECRET = 'whsec_test_secret';
const stripe = new Stripe('sk_test_unused');

/** Stands in for Stripe's API: records calls and returns fake PaymentIntents. */
let providerCalls = 0;
const fakeProvider: PaymentProvider = {
  async createPaymentIntent({ idempotencyKey }) {
    providerCalls++;
    const id = `pi_${crypto.createHash('md5').update(idempotencyKey).digest('hex').slice(0, 20)}`;
    return { id, clientSecret: `${id}_secret_test` };
  },
};
beforeEach(() => {
  providerCalls = 0;
  setPaymentProvider(fakeProvider);
});

function startTopUp(token: string, amount: number, key = newKey()) {
  return request(app).post('/api/topups').set(auth(token)).set('Idempotency-Key', key).send({ amount });
}

async function paymentIntentIdOf(topupId: string) {
  const { rows } = await pool.query('SELECT provider_payment_id FROM topups WHERE id = $1', [topupId]);
  return rows[0].provider_payment_id as string;
}

/** Builds a Stripe event and signs it exactly the way Stripe does. */
function stripeEvent(type: string, object: Record<string, unknown>, eventId = `evt_${crypto.randomUUID()}`) {
  const payload = JSON.stringify({ id: eventId, object: 'event', type, data: { object } });
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET });
  return { payload, signature, eventId };
}

function deliver(event: { payload: string; signature: string }) {
  return request(app)
    .post('/api/webhooks/stripe')
    .set('Content-Type', 'application/json')
    .set('Stripe-Signature', event.signature)
    .send(event.payload);
}

const succeeded = (piId: string, amount: number, currency = 'usd', eventId?: string) =>
  stripeEvent('payment_intent.succeeded', { id: piId, object: 'payment_intent', amount, amount_received: amount, currency }, eventId);

describe('starting a top-up', () => {
  it('creates a pending top-up with a client secret and does not credit yet', async () => {
    const alice = await createUser('Alice');
    const res = await startTopUp(alice.token, 2_000).expect(201);
    expect(res.body).toMatchObject({ amount: 2_000, currency: 'USD', status: 'pending' });
    expect(res.body.clientSecret).toMatch(/_secret_/);
    expect(await balanceOf(alice.token)).toBe(0);
  });

  it('returns the same top-up on retry and calls Stripe once', async () => {
    const alice = await createUser('Alice');
    const key = newKey();
    const first = await startTopUp(alice.token, 2_000, key).expect(201);
    const retry = await startTopUp(alice.token, 2_000, key).expect(201);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body.id).toBe(first.body.id);
    expect(providerCalls).toBe(1);
  });

  it('rolls back and allows a retry when Stripe is unreachable', async () => {
    const alice = await createUser('Alice');
    const key = newKey();
    setPaymentProvider({ createPaymentIntent: async () => { throw new Error('Stripe down'); } });
    await startTopUp(alice.token, 2_000, key).expect(500);
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM topups WHERE user_id = $1', [alice.id]);
    expect(rows[0].n).toBe(0);

    setPaymentProvider(fakeProvider);
    await startTopUp(alice.token, 2_000, key).expect(201);
  });

  it('validates the amount and the idempotency key', async () => {
    const alice = await createUser('Alice');
    await startTopUp(alice.token, 50).expect(400); // below $1 minimum
    await startTopUp(alice.token, 600_000).expect(400); // above $5,000 maximum
    await request(app).post('/api/topups').set(auth(alice.token)).send({ amount: 1_000 }).expect(400);
  });

  it("does not let users see each other's top-ups", async () => {
    const alice = await createUser('Alice');
    const bob = await createUser('Bob');
    const res = await startTopUp(alice.token, 1_000).expect(201);
    await request(app).get(`/api/topups/${res.body.id}`).set(auth(bob.token)).expect(404);
    await request(app).get(`/api/topups/${res.body.id}`).set(auth(alice.token)).expect(200);
  });
});

describe('Stripe webhook', () => {
  it('credits the wallet when the payment succeeds', async () => {
    const alice = await createUser('Alice');
    const topup = (await startTopUp(alice.token, 2_500).expect(201)).body;
    const pi = await paymentIntentIdOf(topup.id);

    const res = await deliver(succeeded(pi, 2_500)).expect(200);
    expect(res.body.outcome).toBe('credited');
    expect(await balanceOf(alice.token)).toBe(2_500);

    const status = await request(app).get(`/api/topups/${topup.id}`).set(auth(alice.token)).expect(200);
    expect(status.body).toMatchObject({ status: 'succeeded' });
    expect(status.body.transactionId).toBeTruthy();

    const history = await request(app).get('/api/wallet/transactions').set(auth(alice.token)).expect(200);
    expect(history.body.data[0]).toMatchObject({ type: 'topup', amount: 2_500, description: 'Card top-up' });
    await expectLedgerConsistent();
  });

  it('rejects requests without a valid signature', async () => {
    const alice = await createUser('Alice');
    const topup = (await startTopUp(alice.token, 2_500).expect(201)).body;
    const pi = await paymentIntentIdOf(topup.id);
    const event = succeeded(pi, 2_500);

    await request(app).post('/api/webhooks/stripe').set('Content-Type', 'application/json').send(event.payload).expect(400);
    await deliver({ payload: event.payload, signature: 't=123,v1=deadbeef' }).expect(400);
    // Signed body, then tampered (attacker bumps the amount): the signature no longer matches.
    await deliver({ payload: event.payload.replace('2500', '999999'), signature: event.signature }).expect(400);

    expect(await balanceOf(alice.token)).toBe(0);
  });

  it('ignores a redelivered event', async () => {
    const alice = await createUser('Alice');
    const topup = (await startTopUp(alice.token, 1_000).expect(201)).body;
    const event = succeeded(await paymentIntentIdOf(topup.id), 1_000);

    await deliver(event).expect(200);
    const again = await deliver(event).expect(200);
    expect(again.body.outcome).toBe('duplicate');
    expect(await balanceOf(alice.token)).toBe(1_000);
  });

  it('credits once when the same event arrives 10 times at once', async () => {
    const alice = await createUser('Alice');
    const topup = (await startTopUp(alice.token, 1_000).expect(201)).body;
    const event = succeeded(await paymentIntentIdOf(topup.id), 1_000);

    const results = await Promise.all(Array.from({ length: 10 }, () => deliver(event)));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(results.filter((r) => r.body.outcome === 'credited')).toHaveLength(1);
    expect(await balanceOf(alice.token)).toBe(1_000);
    await expectLedgerConsistent();
  });

  it('credits once when different events report the same payment at once', async () => {
    const alice = await createUser('Alice');
    const topup = (await startTopUp(alice.token, 1_000).expect(201)).body;
    const pi = await paymentIntentIdOf(topup.id);

    const results = await Promise.all(Array.from({ length: 10 }, () => deliver(succeeded(pi, 1_000))));
    expect(results.filter((r) => r.body.outcome === 'credited')).toHaveLength(1);
    expect(results.filter((r) => r.body.outcome === 'already_processed')).toHaveLength(9);
    expect(await balanceOf(alice.token)).toBe(1_000);
  });

  it('does not credit when the paid amount differs from the top-up', async () => {
    const alice = await createUser('Alice');
    const topup = (await startTopUp(alice.token, 5_000).expect(201)).body;
    const res = await deliver(succeeded(await paymentIntentIdOf(topup.id), 100)).expect(200);

    expect(res.body.outcome).toBe('failed');
    expect(await balanceOf(alice.token)).toBe(0);
    const status = await request(app).get(`/api/topups/${topup.id}`).set(auth(alice.token)).expect(200);
    expect(status.body.status).toBe('failed');
    expect(status.body.failureReason).toMatch(/mismatch/i);
  });

  it('marks a declined payment as failed, then credits if the user retries successfully', async () => {
    const alice = await createUser('Alice');
    const topup = (await startTopUp(alice.token, 1_500).expect(201)).body;
    const pi = await paymentIntentIdOf(topup.id);

    await deliver(
      stripeEvent('payment_intent.payment_failed', {
        id: pi, object: 'payment_intent', amount: 1_500, amount_received: 0, currency: 'usd',
        last_payment_error: { message: 'Your card was declined.' },
      }),
    ).expect(200);
    let status = await request(app).get(`/api/topups/${topup.id}`).set(auth(alice.token)).expect(200);
    expect(status.body).toMatchObject({ status: 'failed', failureReason: 'Your card was declined.' });

    await deliver(succeeded(pi, 1_500)).expect(200);
    status = await request(app).get(`/api/topups/${topup.id}`).set(auth(alice.token)).expect(200);
    expect(status.body).toMatchObject({ status: 'succeeded', failureReason: null });
    expect(await balanceOf(alice.token)).toBe(1_500);
  });

  it('acknowledges payments it does not know about and unrelated event types', async () => {
    const unknown = await deliver(succeeded('pi_does_not_exist', 1_000)).expect(200);
    expect(unknown.body.outcome).toBe('unknown_payment');
    const other = await deliver(stripeEvent('customer.created', { id: 'cus_123', object: 'customer' })).expect(200);
    expect(other.body.outcome).toBe('ignored');
  });
});

import Stripe from 'stripe';
import { config } from '../../config';
import { AppError } from '../../utils/errors';

/**
 * The only thing the top-up flow needs from a payment provider. Keeping it behind
 * an interface means tests can use a fake, and another provider could be added later.
 */
export interface PaymentProvider {
  createPaymentIntent(input: {
    amount: number;
    currency: string;
    metadata: Record<string, string>;
    idempotencyKey: string;
  }): Promise<{ id: string; clientSecret: string }>;
}

let stripeClient: Stripe | null = null;

/** Lazily created so the app can start without Stripe keys (e.g. in tests). */
export function getStripe(): Stripe {
  if (!stripeClient) {
    if (!config.stripeSecretKey) {
      throw new AppError(503, 'STRIPE_NOT_CONFIGURED', 'Card top-ups are unavailable: STRIPE_SECRET_KEY is not set');
    }
    stripeClient = new Stripe(config.stripeSecretKey);
  }
  return stripeClient;
}

export const stripeProvider: PaymentProvider = {
  async createPaymentIntent({ amount, currency, metadata, idempotencyKey }) {
    const intent = await getStripe().paymentIntents.create(
      {
        amount,
        currency: currency.toLowerCase(),
        metadata,
        automatic_payment_methods: { enabled: true },
      },
      // Stripe deduplicates on this key, so a retried request returns the same intent.
      { idempotencyKey },
    );
    return { id: intent.id, clientSecret: intent.client_secret! };
  },
};

let current: PaymentProvider = stripeProvider;
export const paymentProvider = () => current;
/** Test hook: swap in a fake provider. */
export const setPaymentProvider = (provider: PaymentProvider) => {
  current = provider;
};

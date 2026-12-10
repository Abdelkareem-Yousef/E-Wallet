-- Card top-ups. A row is created as 'pending' when the user starts paying and
-- only becomes 'succeeded' (and credits the wallet) when Stripe's signed
-- webhook confirms the payment.
CREATE TABLE topups (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             UUID NOT NULL REFERENCES users(id),
  account_id          UUID NOT NULL REFERENCES accounts(id),
  amount              BIGINT NOT NULL CHECK (amount > 0),
  currency            CHAR(3) NOT NULL DEFAULT 'USD',
  status              TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'succeeded', 'failed')),
  provider            TEXT NOT NULL DEFAULT 'stripe',
  provider_payment_id TEXT UNIQUE,        -- Stripe PaymentIntent id (pi_...)
  client_secret       TEXT,               -- handed to the frontend to confirm the payment
  transaction_id      UUID UNIQUE REFERENCES transactions(id), -- set once credited; UNIQUE = credited at most once
  failure_reason      TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT succeeded_has_transaction CHECK (status <> 'succeeded' OR transaction_id IS NOT NULL)
);
CREATE INDEX topups_user_idx ON topups (user_id, created_at DESC);

-- Stripe can deliver the same event more than once. Recording each event id
-- (in the same DB transaction as its effects) means a redelivery is a no-op.
CREATE TABLE webhook_events (
  id           TEXT PRIMARY KEY,           -- Stripe event id (evt_...)
  provider     TEXT NOT NULL DEFAULT 'stripe',
  type         TEXT NOT NULL,
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

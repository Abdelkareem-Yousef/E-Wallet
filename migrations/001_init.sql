-- Users -----------------------------------------------------------------
CREATE TABLE users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT NOT NULL UNIQUE,
  full_name     TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE refresh_tokens (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  TEXT NOT NULL UNIQUE,      -- SHA-256 of the token, never the raw token
  expires_at  TIMESTAMPTZ NOT NULL,
  revoked_at  TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Ledger ----------------------------------------------------------------
-- Every pocket of money is an account. Users own 'wallet' accounts;
-- 'system' accounts represent the outside world (e.g. card top-ups).
CREATE TABLE accounts (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID REFERENCES users(id),
  type       TEXT NOT NULL CHECK (type IN ('wallet', 'system')),
  code       TEXT UNIQUE,                 -- name for system accounts
  currency   CHAR(3) NOT NULL DEFAULT 'USD',
  -- Cached balance in minor units (cents). Updated in the same DB
  -- transaction as the ledger entries, so it always matches SUM(entries).
  balance    BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Wallets can never go negative; system accounts can.
  CONSTRAINT wallet_non_negative CHECK (type <> 'wallet' OR balance >= 0),
  CONSTRAINT wallet_has_owner   CHECK (type <> 'wallet' OR user_id IS NOT NULL)
);
CREATE UNIQUE INDEX one_wallet_per_user_currency
  ON accounts (user_id, currency) WHERE type = 'wallet';

CREATE TABLE transactions (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  type        TEXT NOT NULL CHECK (type IN ('transfer', 'topup')),
  status      TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('pending', 'completed', 'failed')),
  description TEXT,
  initiated_by UUID REFERENCES users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Double entry: each transaction has >= 2 entries whose amounts sum to 0.
-- Negative amount = debit (money leaves), positive = credit (money arrives).
CREATE TABLE entries (
  id             BIGSERIAL PRIMARY KEY,
  transaction_id UUID NOT NULL REFERENCES transactions(id),
  account_id     UUID NOT NULL REFERENCES accounts(id),
  amount         BIGINT NOT NULL CHECK (amount <> 0),
  balance_after  BIGINT NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX entries_account_idx ON entries (account_id, id DESC);
CREATE INDEX entries_tx_idx ON entries (transaction_id);

-- Database-level guarantee that every transaction balances. The trigger is
-- deferred, so it runs at COMMIT after all entries are inserted.
CREATE FUNCTION check_transaction_balanced() RETURNS TRIGGER AS $$
DECLARE total BIGINT;
BEGIN
  SELECT COALESCE(SUM(amount), 0) INTO total FROM entries WHERE transaction_id = NEW.transaction_id;
  IF total <> 0 THEN
    RAISE EXCEPTION 'Transaction % is unbalanced (sum = %)', NEW.transaction_id, total;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER entries_balanced
  AFTER INSERT ON entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_transaction_balanced();

-- Ledger rows are append-only: corrections are made with new entries.
CREATE FUNCTION forbid_entry_changes() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Ledger entries are immutable';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER entries_immutable
  BEFORE UPDATE OR DELETE ON entries
  FOR EACH ROW EXECUTE FUNCTION forbid_entry_changes();

-- Idempotency -----------------------------------------------------------
-- Stores the first response for (user, key) so retries get the same answer
-- instead of moving money twice.
CREATE TABLE idempotency_keys (
  user_id         UUID NOT NULL REFERENCES users(id),
  key             TEXT NOT NULL,
  request_hash    TEXT NOT NULL,
  response_status INT,
  response_body   JSONB,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);

-- System account that funds top-ups (Stripe will post here in phase 2).
INSERT INTO accounts (type, code, currency) VALUES ('system', 'external:topups', 'USD');

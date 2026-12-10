-- Phase 4: security ------------------------------------------------------

-- Audit log: an append-only record of security-relevant actions (logins,
-- failed logins, transfers, OTP attempts, top-ups, rate-limit hits).
-- Money events are written in the same transaction as the money movement,
-- so the log can't claim something happened that rolled back.
CREATE TABLE audit_logs (
  id         BIGSERIAL PRIMARY KEY,
  user_id    UUID REFERENCES users(id) ON DELETE SET NULL,
  action     TEXT NOT NULL,
  ip         TEXT,
  user_agent TEXT,
  metadata   JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_user_idx ON audit_logs (user_id, id DESC);
CREATE INDEX audit_logs_action_idx ON audit_logs (action, created_at DESC);

-- Like ledger entries, audit rows can never be edited or deleted, so an
-- attacker (or a bug) can't quietly erase the evidence.
CREATE FUNCTION forbid_audit_changes() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Audit logs are append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER audit_logs_immutable
  BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION forbid_audit_changes();

-- Transfer challenges: a large transfer waits here until the user confirms
-- it with a one-time code. Only a hash of the code is stored.
CREATE TABLE transfer_challenges (
  id              UUID PRIMARY KEY,
  user_id         UUID NOT NULL REFERENCES users(id),
  recipient_email TEXT NOT NULL,
  amount          BIGINT NOT NULL CHECK (amount > 0),
  note            TEXT,
  code_hash       TEXT NOT NULL,
  attempts        INT NOT NULL DEFAULT 0,
  max_attempts    INT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'locked')),
  transaction_id  UUID UNIQUE REFERENCES transactions(id),
  expires_at      TIMESTAMPTZ NOT NULL,
  confirmed_at    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT confirmed_has_transaction CHECK (status <> 'confirmed' OR transaction_id IS NOT NULL)
);
CREATE INDEX transfer_challenges_user_idx ON transfer_challenges (user_id, created_at DESC);

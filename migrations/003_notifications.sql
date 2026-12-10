-- Notifications are written in the SAME database transaction as the money
-- movement they describe. So there's never a "you received $20" without the $20,
-- or $20 without the notification. Socket.IO pushes them after commit; if the
-- user is offline, they fetch them from the API later.
CREATE TABLE notifications (
  id         BIGSERIAL PRIMARY KEY,
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type       TEXT NOT NULL,   -- transfer.received | topup.succeeded | topup.failed
  data       JSONB NOT NULL,
  read_at    TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX notifications_user_idx ON notifications (user_id, id DESC);
CREATE INDEX notifications_unread_idx ON notifications (user_id) WHERE read_at IS NULL;

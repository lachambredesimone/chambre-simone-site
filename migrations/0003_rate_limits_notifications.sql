-- Durable, privacy-preserving rate limits and internal notification status.
CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT NOT NULL PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_limits_window ON rate_limits(window_start);
ALTER TABLE reservations ADD COLUMN notification_status TEXT NOT NULL DEFAULT 'not_configured';

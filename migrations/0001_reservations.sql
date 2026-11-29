CREATE TABLE IF NOT EXISTS reservations (
  id TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT,
  arrival_date TEXT NOT NULL,
  guests INTEGER NOT NULL DEFAULT 2,
  booking_type TEXT NOT NULL DEFAULT 'standard',
  message TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','rejected','expired','blocked')),
  hold_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reservations_dates_status ON reservations(arrival_date, status);
CREATE INDEX IF NOT EXISTS idx_reservations_status_expiry ON reservations(status, hold_expires_at);

-- Prevent two active reservations from claiming the same arrival date.
CREATE UNIQUE INDEX IF NOT EXISTS uq_reservations_active_date ON reservations(arrival_date) WHERE status IN ('pending','confirmed','blocked');

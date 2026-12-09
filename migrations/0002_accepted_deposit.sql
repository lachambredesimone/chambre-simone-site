-- Add the accepted state used while waiting for the 30% deposit.
-- Rebuild the table to extend its CHECK constraint while preserving existing records.
CREATE TABLE reservations_new (
  id TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT,
  arrival_date TEXT NOT NULL,
  guests INTEGER NOT NULL DEFAULT 2,
  booking_type TEXT NOT NULL DEFAULT 'standard',
  message TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','confirmed','rejected','expired','blocked')),
  hold_expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO reservations_new (id,name,email,phone,arrival_date,guests,booking_type,message,status,hold_expires_at,created_at,updated_at)
SELECT id,name,email,phone,arrival_date,guests,booking_type,message,status,hold_expires_at,created_at,updated_at FROM reservations;
DROP TABLE reservations;
ALTER TABLE reservations_new RENAME TO reservations;
CREATE INDEX idx_reservations_dates_status ON reservations(arrival_date, status);
CREATE INDEX idx_reservations_status_expiry ON reservations(status, hold_expires_at);
CREATE UNIQUE INDEX uq_reservations_active_date ON reservations(arrival_date) WHERE status IN ('pending','accepted','confirmed','blocked');

-- Téléphones de la société : compte livreur lié à un téléphone, batterie, alertes GPS coupé / batterie faible.
ALTER TABLE couriers ADD COLUMN device_id TEXT;
ALTER TABLE couriers ADD COLUMN device_label TEXT;
ALTER TABLE couriers ADD COLUMN device_lock INTEGER NOT NULL DEFAULT 0;
ALTER TABLE couriers ADD COLUMN device_bind INTEGER NOT NULL DEFAULT 0;
ALTER TABLE couriers ADD COLUMN device_bound_at INTEGER;
ALTER TABLE couriers ADD COLUMN battery INTEGER;
ALTER TABLE couriers ADD COLUMN battery_at INTEGER;
INSERT OR IGNORE INTO settings (key, value) VALUES ('gps_silent_min', '10'), ('battery_low', '15');

-- Connexion avec Google (aussi ajouté à l'exécution par ensureGoogleColumn) et identifiant client Google (Paramètres).
ALTER TABLE users ADD COLUMN google_sub TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google ON users(google_sub);
INSERT OR IGNORE INTO settings (key, value) VALUES ('google_client_id', '');

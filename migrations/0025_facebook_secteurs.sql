-- Connexion avec Facebook (aussi ajouté à l'exécution par ensureFacebookColumn), prix par secteur, volumes des tailles.
ALTER TABLE users ADD COLUMN facebook_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_facebook ON users(facebook_id);
INSERT OR IGNORE INTO settings (key, value) VALUES ('facebook_app_id', ''), ('facebook_app_secret', ''),
  ('price_mode', 'distance'), ('axe_city_fee', '2000'), ('axe_periph_fee', '5000'), ('periph_places', ''), ('landmarks', ''),
  ('vol_kg_m3', '200'), ('cat_s_m3', '0.015'), ('cat_m_m3', '0.05'), ('cat_l_m3', '0.15');

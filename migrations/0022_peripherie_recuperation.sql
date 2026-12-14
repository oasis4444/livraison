-- Périphérie (livraison loin du centre Alefa = au moins le tarif Périphérie) et récupération éloignée (1 000 / 2 000 Ar).
-- Aussi ajouté à l'exécution par ensureFarSettings (src/worker.js) : sans danger si déjà présent.
INSERT OR IGNORE INTO settings (key, value) VALUES
  ('periph_km', '8'), ('pickup_far1_km', '8'), ('pickup_far1_fee', '1000'), ('pickup_far2_km', '12'), ('pickup_far2_fee', '2000');
-- Zones « éloignée » et « très éloignée » après la Périphérie.
INSERT OR IGNORE INTO settings (key, value) VALUES ('zone4_km', '15'), ('zone5_km', '25'), ('zone5_fee', '8000'), ('zone6_fee', '10000');

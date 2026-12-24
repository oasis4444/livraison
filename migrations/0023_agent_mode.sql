-- Commandes centralisées : chaque envoi d'un client attend l'agent, qui fixe le prix et les horaires (0 = programmation automatique).
INSERT OR IGNORE INTO settings (key, value) VALUES ('agent_mode', '1');

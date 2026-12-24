// Émulation minimale de l'API Cloudflare D1 au-dessus de node:sqlite, pour les tests locaux.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';

class Stmt {
  constructor(db, sql) { this.db = db; this.sql = sql; this.params = []; }
  bind(...p) { this.params = p.map((v) => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v)); return this; }
  // Comme Cloudflare D1 : au-delà de 100 colonnes dans un résultat → « too many columns in result set ».
  _s() {
    const st = this.db.prepare(this.sql);
    if (typeof st.columns === 'function' && st.columns().length > 100) throw new Error(`D1: too many columns in result set (${st.columns().length})`);
    return st;
  }
  async first() { return this._s().get(...this.params) ?? null; }
  async all() { return { results: this._s().all(...this.params).map((r) => ({ ...r })) }; }
  async run() { const r = this._s().run(...this.params); return { meta: { last_row_id: Number(r.lastInsertRowid), changes: Number(r.changes) } }; }
  _exec() { return this.run(); }
}

export function createD1(migrationsDir, file = ':memory:') {
  const db = new DatabaseSync(file);
  for (const f of readdirSync(migrationsDir).sort()) db.exec(readFileSync(`${migrationsDir}/${f}`, 'utf8'));
  // Les tests anciens vérifient la programmation automatique : mode agent coupé par défaut (tests/agent.test.mjs l'active).
  db.exec("UPDATE settings SET value = '0' WHERE key = 'agent_mode'");
  return {
    raw: db,
    prepare: (sql) => new Stmt(db, sql),
    async batch(stmts) {
      db.exec('BEGIN');
      try { const out = []; for (const s of stmts) out.push(await s.run()); db.exec('COMMIT'); return out; }
      catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  };
}

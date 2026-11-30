// The same four calls over Cloudflare's Durable Object SQLite and over node:sqlite.
const clean = (a) => a.map((v) => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v));

export function doSql(storage) {
  const sql = storage.sql;
  return {
    all: (q, ...a) => sql.exec(q, ...clean(a)).toArray(),
    one: (q, ...a) => sql.exec(q, ...clean(a)).toArray()[0] ?? null,
    run: (q, ...a) => { sql.exec(q, ...clean(a)).toArray(); },
    tx: (fn) => storage.transactionSync(fn),
  };
}

export function nodeSql(db) {
  const cache = new Map();
  const st = (q) => { let s = cache.get(q); if (!s) { s = db.prepare(q); cache.set(q, s); } return s; };
  return {
    all: (q, ...a) => st(q).all(...clean(a)).map((r) => ({ ...r })),
    one: (q, ...a) => { const r = st(q).get(...clean(a)); return r ? { ...r } : null; },
    run: (q, ...a) => { st(q).run(...clean(a)); },
    tx: (fn) => { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } },
    raw: db,
  };
}

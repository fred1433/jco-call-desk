// Fills the desk schema with fictional history, then times the two screens a rep keeps open.
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { nodeSql } from '../src/sql.js';
import { Desk, QUEUE_SQL, INBOX_SQL, BASE, REPS } from '../src/desk.js';

export function fill(leads = 50000) {
  const raw = new DatabaseSync(':memory:');
  const desk = new Desk(nodeSql(raw));
  desk.init();
  // mulberry32: a small seeded generator, so every run builds the same fictional history.
  let a = 11; const rnd = (k) => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return (((t ^ (t >>> 14)) >>> 0) % k); };
  const reps = [...REPS, 'rep3', 'rep4', 'rep5', 'rep6', 'rep7', 'rep8'];
  raw.exec('BEGIN');
  const ins = {
    c: raw.prepare('INSERT INTO contacts (id, name, created_at) VALUES (?, ?, ?)'),
    p: raw.prepare('INSERT INTO phones (e164, contact_id) VALUES (?, ?)'),
    h: raw.prepare('INSERT INTO houses (id, addr_key, street, city) VALUES (?, ?, ?, ?)'),
    ch: raw.prepare('INSERT INTO contact_houses (contact_id, house_id) VALUES (?, ?)'),
    l: raw.prepare(`INSERT INTO leads (id, house_id, status, source, last_source, assigned_rep, attempts, callback_due, created_at, last_touch)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    call: raw.prepare(`INSERT INTO calls (call_sid, lead_id, direction, status, created_at) VALUES (?, ?, 'inbound', 'completed', ?)`),
    t: raw.prepare('INSERT INTO tasks (kind, ref_sid, lead_id, state, owner, opened_at, handled_by, handled_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
  };
  let tasks = 0; let calls = 0;
  for (let i = 1; i <= leads; i++) {
    const age = rnd(4 * 365) * 86400e3;
    const active = rnd(100) < 6;
    ins.c.run(i, `Seller ${i}`, BASE - age);
    ins.p.run(`+1586${String(1000000 + i).slice(-7)}`, i);
    ins.h.run(i, `${i} demo st|warren`, `${i} Demo St`, 'Warren');
    ins.ch.run(i, i);
    ins.l.run(i, i, active ? 'active' : 'closed', 'Main line', 'Main line', reps[rnd(reps.length)], rnd(6),
      active && rnd(5) === 0 ? BASE + rnd(8) * 3600e3 : null, BASE - age, BASE - age + rnd(30) * 86400e3);
    for (let k = 0; k < 1 + rnd(4); k++) ins.call.run(`CA${i}x${k}`, i, BASE - age + k * 3600e3), calls++;
    for (let k = 0; k < rnd(3); k++) {
      const open = active && rnd(40) === 0;
      ins.t.run('missed_call', `CA${i}x${k}`, i, open ? 'open' : 'handled', open ? null : 'dana', BASE - age + k * 3600e3, open ? null : 'dana', open ? null : BASE - age);
      tasks++;
    }
  }
  raw.exec('COMMIT');
  raw.exec('ANALYZE');
  return { desk, raw, counts: { leads, calls, tasks, open: desk.db.one("SELECT COUNT(*) AS n FROM tasks WHERE state = 'open'").n } };
}

export function measure(desk, runs = 400) {
  const now = BASE + 3 * 3600e3;
  const p95 = (fn) => {
    const t = [];
    for (let i = 0; i < 30; i++) fn(i); // warm-up: statements prepared, pages in cache, as on a desk already open
    for (let i = 0; i < runs; i++) { const a = performance.now(); fn(i); t.push(performance.now() - a); }
    t.sort((a, b) => a - b);
    return Math.round(t[Math.floor(runs * 0.95)] * 1000) / 1000;
  };
  const plan = (sql, ...a) => desk.db.all(`EXPLAIN QUERY PLAN ${sql}`, ...a).map((r) => r.detail);
  return {
    runs,
    queue_p95_ms: p95((i) => desk.db.all(QUEUE_SQL, REPS[i % 2], now, now, 25)),
    inbox_p95_ms: p95(() => desk.db.all(INBOX_SQL, 50)),
    queue_plan: plan(QUEUE_SQL, 'dana', now, now, 25),
    inbox_plan: plan(INBOX_SQL, 50),
  };
}

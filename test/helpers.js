import { DatabaseSync } from 'node:sqlite';
import { nodeSql } from '../src/sql.js';
import { Desk } from '../src/desk.js';
import { Runner } from '../src/runner.js';
import { Scene } from '../src/scene.js';
import { seed } from '../src/sim.js';

export const ALL = new Set(['dana', 'luis']);
export function makeDesk(path = ':memory:') {
  const desk = new Desk(nodeSql(new DatabaseSync(path)));
  desk.init();
  return { desk, run: new Runner(desk, 'testsession01') };
}
export const n = (desk, sql, ...a) => desk.db.one(sql, ...a).n;

// Plays the whole morning in Node: same steps, same webhooks, same signature check, no timers.
export async function playMorning({ claimAs = 'dana', replyAs = 'luis', online = () => ALL, prePlay = false } = {}) {
  const { desk, run } = makeDesk();
  desk.db.tx(() => seed(desk));
  const queue = [];
  const scene = new Scene(desk, run, { schedule: (s) => queue.push(...s), online });
  if (prePlay) await scene.prePlay(); else scene.start();
  if (prePlay && desk.meta('waiting') === 'claim') queue.push({ d: 0 });
  const act = (op, task, r) => { scene.afterAction(op, task, r); return r; };
  while (queue.length) {
    await scene.step(queue.shift());
    const S = JSON.parse(desk.meta('sids'));
    if (desk.meta('waiting') === 'claim') {
      const t = desk.db.one("SELECT * FROM tasks WHERE kind = 'missed_call' AND ref_sid = ?", S.ca);
      desk.db.tx(() => act('claim', t, desk.claim(t.id, claimAs)));
    }
    if (desk.meta('waiting') === 'reply') {
      const t = desk.db.one("SELECT * FROM tasks WHERE kind = 'sms' AND ref_sid = ?", S.sm);
      desk.db.tx(() => act('reply', t, desk.reply(t.id, replyAs, 'Thanks', 'SM' + 'a'.repeat(32))));
    }
  }
  return { desk, run, S: JSON.parse(desk.meta('sids')) };
}

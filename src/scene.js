// Drives the simulated morning: runs one step, and decides what comes next after a person acts.
// The Durable Object persists the queue of steps and its timer; the Node tests drive the same code in a loop.
import { beatSteps, nextBeatsAfter } from './sim.js';
import { REPS } from './desk.js';

export class Scene {
  constructor(desk, runner, { schedule, online }) { this.desk = desk; this.runner = runner; this.schedule = schedule; this.online = online; }

  start() {
    if (Number(this.desk.meta('beat') || 0) > 0 || this.desk.meta('started')) return false;
    this.desk.setMeta('started', 1);
    this.schedule([...beatSteps(1, this.desk), ...beatSteps(2, this.desk), ...beatSteps(3, this.desk)]);
    return true;
  }

  // A visit opens at 9:12: the form and the unanswered call already played, the missed call waiting on both desks.
  // Both desks count as online for that call (it rang before the visitor arrived).
  async prePlay() {
    const d = this.desk;
    d.db.tx(() => d.setMeta('started', 1));
    const online = this.online;
    this.online = () => new Set(REPS);
    try { for (const s of [...beatSteps(1, d), ...beatSteps(2, d), ...beatSteps(3, d)]) await this.step(s); }
    finally { this.online = online; }
  }

  async step(s) {
    const d = this.desk;
    if (s.clock) d.db.tx(() => d.setClock(s.clock));
    if (s.form) d.db.tx(() => d.ingestForm(s.form));
    if (s.text) d.db.tx(() => d.sendText(s.text.leadId, s.text.rep, s.text.to, s.text.from, s.text.body, s.text.sid));
    if (s.hook && !(s.leg && d.meta('dialed') !== '1')) {
      const r = await this.runner.send(s.hook, s.p, this.online());
      if (s.hook === 'voice') d.db.tx(() => d.setMeta('dialed', /<Dial/.test(r.twiml || '') ? 1 : 0));
    }
    if (s.beat) d.db.tx(() => { d.setMeta('beat', s.beat); d.emit('beat', { beat: s.beat }); });
    if (s.wait) {
      d.db.tx(() => d.setMeta('waiting', s.wait));
      // The visitor may already have done what this beat waits for.
      const S = JSON.parse(d.meta('sids'));
      if (s.wait === 'claim') {
        const t = d.db.one("SELECT * FROM tasks WHERE kind = 'missed_call' AND ref_sid = ?", S.ca);
        if (t && t.owner) this.afterAction('claim', t, { ok: true });
      }
      if (s.wait === 'reply' && d.meta('replySid')) {
        const t = d.db.one("SELECT * FROM tasks WHERE kind = 'sms' AND ref_sid = ?", S.sm);
        this.afterAction('reply', t, { ok: true, messageSid: d.meta('replySid') });
      }
    }
  }

  afterAction(op, task, result) {
    if (!result.ok || !task) return;
    const d = this.desk;
    const S = JSON.parse(d.meta('sids') || '{}');
    if (op === 'reply' && task.ref_sid === S.sm && result.messageSid) d.setMeta('replySid', result.messageSid);
    const steps = nextBeatsAfter(d, op, task, result);
    if (steps) { d.setMeta('waiting', null); this.schedule(steps); }
  }
}

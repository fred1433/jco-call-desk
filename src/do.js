// One Durable Object per demo visit: its own SQLite database, its own WebSockets, its own timer.
import { DurableObject } from 'cloudflare:workers';
import { Desk, REPS } from './desk.js';
import { doSql } from './sql.js';
import { Runner, newSid } from './runner.js';
import { Scene } from './scene.js';
import { seed } from './sim.js';
import { LABS } from './lab.js';

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

export class CallDesk extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.db = doSql(ctx.storage);
    this.desk = new Desk(this.db);
    ctx.blockConcurrencyWhile(async () => { this.desk.init(); });
  }

  sid() { return this.desk.meta('sid') || 'unknown'; }
  online() { return new Set(this.ctx.getWebSockets().map((ws) => ws.deserializeAttachment()?.rep).filter(Boolean)); }
  scene() {
    return new Scene(this.desk, new Runner(this.desk, this.sid()), { schedule: (steps) => this.schedule(steps), online: () => this.online() });
  }
  // A fresh visit opens at 9:12 with the missed call on both desks; "Replay from 8:40" seeds without that and plays it.
  async ensureSeeded({ preplay = true } = {}) {
    if (this.desk.meta('seeded')) return;
    await this.ctx.blockConcurrencyWhile(async () => {
      if (this.desk.meta('seeded')) return;
      this.db.tx(() => seed(this.desk));
      if (preplay) await this.scene().prePlay();
      this.desk.setMeta('seeded', 1);
    });
  }

  schedule(steps) {
    let t = Math.max(Date.now(), this.db.one('SELECT MAX(due) AS m FROM outbox')?.m || 0);
    for (const s of steps) { t += s.d || 0; this.db.run('INSERT INTO outbox (due, payload) VALUES (?, ?)', t, JSON.stringify(s)); }
    this.arm();
  }
  arm() {
    const next = this.db.one('SELECT MIN(due) AS m FROM outbox')?.m;
    if (next) this.ctx.storage.setAlarm(next).catch(() => {});
  }
  async alarm() {
    const scene = this.scene();
    for (let i = 0; i < 40; i++) {
      const row = this.db.one('SELECT * FROM outbox WHERE due <= ? ORDER BY due, id LIMIT 1', Date.now() + 30);
      if (!row) break;
      this.db.run('DELETE FROM outbox WHERE id = ?', row.id);
      await scene.step(JSON.parse(row.payload));
      this.push();
    }
    this.arm();
  }

  async fetch(req) {
    const url = new URL(req.url);
    const sid = req.headers.get('x-session');
    if (sid && this.desk.meta('sid') !== sid) this.desk.setMeta('sid', sid);
    const [kind, name] = url.pathname.split('/').filter(Boolean);

    if (kind === 'ws') {
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('Expected a WebSocket', { status: 426 });
      const rep = url.searchParams.get('rep');
      if (!REPS.includes(rep)) return new Response('Unknown rep', { status: 400 });
      await this.ensureSeeded();
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ rep, seq: 0, hello: false });
      this.push();
      return new Response(null, { status: 101, webSocket: client });
    }

    if (kind === 'twilio' && req.method === 'POST') {
      await this.ensureSeeded();
      const params = {};
      for (const [k, v] of await req.formData()) params[k] = String(v);
      const r = await this.scene().runner.receive(name, params, req.headers.get('X-Twilio-Signature'), this.online());
      this.push();
      return new Response(r.twiml || '', { status: r.status, headers: { 'content-type': 'text/xml' } });
    }

    if (kind === 'lab' && req.method === 'POST') {
      const lab = LABS[name];
      if (!lab) return json({ error: 'unknown replay' }, 404);
      await this.ctx.storage.deleteAll();
      this.desk.init();
      this.desk.setMeta('sid', sid);
      try { return json(await lab(this.desk, new Runner(this.desk, sid))); }
      catch (e) { return json({ pass: false, lines: [{ ok: false, text: `The replay stopped: ${e.message}` }] }, 500); }
    }
    return new Response('Not found', { status: 404 });
  }

  async webSocketMessage(ws, raw) {
    let m; try { m = JSON.parse(raw); } catch { return; }
    const att = ws.deserializeAttachment() || {};
    if (m.t === 'hello') {
      att.seq = m.epoch && m.epoch === this.desk.meta('epoch') ? Number(m.since) || 0 : 0;
      ws.serializeAttachment(att);
      this.sendTo(ws, this.snap());
      return;
    }
    if (m.t === 'replay') { await this.reset(false); this.db.tx(() => this.scene().start()); this.push(); return; }
    if (m.t === 'reset') { await this.reset(true); return; }
    if (m.t === 'act') {
      const r = this.act(att.rep, m);
      ws.send(JSON.stringify({ t: 'ack', id: m.id, ok: !!r.ok, msg: r.msg || null }));
      this.push();
    }
  }
  async webSocketClose(ws, code) { try { ws.close(code === 1005 ? 1000 : code); } catch {} this.push(ws); }
  async webSocketError(ws) { this.push(ws); }

  act(rep, m) {
    const d = this.desk;
    const scene = this.scene();
    return this.db.tx(() => {
      const task = d.task(Number(m.taskId));
      if (!task) return { ok: false, msg: 'This item is gone (the desk was reset).' };
      let r;
      if (m.op === 'claim') r = d.claim(task.id, rep);
      else if (m.op === 'reply') {
        const S = JSON.parse(d.meta('sids') || '{}');
        const body = task.ref_sid === S.sm ? "Thanks Denise. I'll text you after 3 with a time to see the house." : 'Thanks for your message. I will call you shortly.';
        r = d.reply(task.id, rep, body, newSid('SM'));
        if (r.ok && task.ref_sid !== S.sm) {
          const st = (s) => ({ MessageSid: r.messageSid, MessageStatus: s });
          this.schedule([{ d: 800, hook: 'sms-status', p: st('sent') }, { d: 1000, hook: 'sms-status', p: st('delivered') }]);
        }
      } else if (m.op === 'callback') r = d.callback(task.id, rep);
      else if (m.op === 'handle') r = d.handle(task.id, rep, Number(m.version));
      else if (m.op === 'reassign') r = d.reassign(task.id, rep, m.to);
      else if (m.op === 'link') r = d.link(task.id, rep, Number(m.target));
      else r = { ok: false, msg: 'Unknown action' };
      scene.afterAction(m.op, task, r);
      return r;
    });
  }

  async reset(preplay = true) {
    const sid = this.sid();
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.desk.init();
    this.desk.setMeta('sid', sid);
    await this.ensureSeeded({ preplay });
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() || {};
      att.seq = 0; ws.serializeAttachment(att);
      try { ws.send(JSON.stringify({ t: 'reset' })); } catch {}
    }
    this.push();
  }

  snap(skip) {
    const s = this.desk.snapshot();
    s.online = [...new Set(this.ctx.getWebSockets().filter((w) => w !== skip).map((w) => w.deserializeAttachment()?.rep).filter(Boolean))];
    return s;
  }
  // Each socket gets every event after its own cursor, then the current state. A socket that missed a push
  // (or a desk restarted before pushing) catches up on its next hello: nothing lost, nothing twice.
  push(skip) {
    const snap = this.snap(skip);
    for (const ws of this.ctx.getWebSockets()) if (ws !== skip && ws.deserializeAttachment()?.hello) this.sendTo(ws, snap);
  }
  sendTo(ws, snap) {
    const att = ws.deserializeAttachment() || {};
    const events = this.desk.eventsSince(att.seq || 0);
    const seq = events.length ? events[events.length - 1].seq : att.seq || 0;
    try {
      ws.send(JSON.stringify({ t: 'update', seq, events, state: snap }));
      att.seq = seq; att.hello = true; ws.serializeAttachment(att);
    } catch {}
  }
}

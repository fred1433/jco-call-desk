// Card "A missed call nobody sees".
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeDesk, ALL, n, playMorning } from './helpers.js';
import { missedCalls } from '../src/lab.js';
import { DENISE, seed } from '../src/sim.js';
import { Scene } from '../src/scene.js';

const CA = 'CA' + 'a'.repeat(32);
const LEG = 'CA' + 'b'.repeat(32);
const base = { AccountSid: 'AC1', CallSid: CA, From: '+15865550142', To: '+15865550101' };
const dial = { ...base, CallStatus: 'in-progress', DialCallSid: LEG, DialCallStatus: 'no-answer', DialBridged: 'false' };
const leg = (CallStatus, SequenceNumber) => ({ AccountSid: 'AC1', CallSid: LEG, ParentCallSid: CA, CallStatus, SequenceNumber: String(SequenceNumber) });

async function ringing(desk, run, online = ALL) {
  desk.db.tx(() => desk.ingestForm(DENISE));
  return run.send('voice', { ...base, CallStatus: 'ringing' }, online);
}

test('[missed] seller call completed, rep never answered, late "ringing", nobody-answered replayed 3 times: one callback, open, no step back', async () => {
  const { desk, run } = makeDesk();
  await ringing(desk, run);
  await run.send('call-status', leg('initiated', 0), ALL);
  await run.send('call-status', { ...base, CallStatus: 'completed', CallDuration: '50' }, ALL);
  await run.send('call-status', leg('no-answer', 2), ALL);
  await run.send('dial-action', dial, ALL);
  await run.send('call-status', leg('ringing', 1), ALL);
  for (let i = 0; i < 3; i++) await run.send('dial-action', dial, ALL);
  assert.equal(n(desk, "SELECT COUNT(*) AS n FROM tasks WHERE kind = 'missed_call'"), 1);
  const t = desk.db.one("SELECT * FROM tasks WHERE kind = 'missed_call'");
  assert.equal(t.state, 'open');
  const c = desk.db.one('SELECT status, leg_status FROM calls WHERE call_sid = ?', CA);
  assert.equal(c.status, 'completed');
  assert.equal(c.leg_status, 'no-answer');
});

test('[missed] a missed call is born only from the Dial action: "completed" alone or an answered dial opens nothing', async () => {
  const { desk, run } = makeDesk();
  await ringing(desk, run);
  await run.send('call-status', { ...base, CallStatus: 'completed' }, ALL);
  assert.equal(n(desk, 'SELECT COUNT(*) AS n FROM tasks'), 0);
  await run.send('dial-action', { ...dial, DialCallStatus: 'completed', DialBridged: 'true' }, ALL);
  assert.equal(n(desk, 'SELECT COUNT(*) AS n FROM tasks'), 0);
  const { desk: d2, run: r2 } = makeDesk();
  await ringing(d2, r2);
  await r2.send('dial-action', { ...dial, DialCallStatus: 'canceled', DialBridged: 'false' }, ALL);
  assert.equal(n(d2, "SELECT COUNT(*) AS n FROM tasks WHERE kind = 'missed_call'"), 1);
});

test('[missed] voicemail after no-answer: in-progress, recording, completed; attached once, nothing closes the task', async () => {
  const { desk, run } = makeDesk();
  await ringing(desk, run);
  const r = await run.send('dial-action', dial, ALL);
  assert.match(r.twiml, /<Record /);
  const url = 'https://api.twilio.com/2010-04-01/Accounts/AC1/Recordings/RE' + 'c'.repeat(32);
  await run.send('record-action', { ...base, CallStatus: 'in-progress', RecordingUrl: url, RecordingDuration: '41' }, ALL);
  const rec = { AccountSid: 'AC1', CallSid: CA, RecordingSid: 'RE' + 'c'.repeat(32), RecordingUrl: url, RecordingStatus: 'completed', RecordingDuration: '41' };
  await run.send('recording', rec, ALL);
  await run.send('recording', rec, ALL);
  await run.send('call-status', { ...base, CallStatus: 'completed' }, ALL);
  const t = desk.db.one("SELECT * FROM tasks WHERE kind = 'missed_call'");
  assert.equal(t.state, 'open');
  assert.equal(t.voicemail_secs, 41);
  assert.equal(desk.eventsSince(0).filter((e) => e.kind === 'voicemail').length, 1);
});

test('[missed] the assigned rep is offline: the call still lands in the other reps\' inbox', async () => {
  const { desk, run } = makeDesk();
  const r = await ringing(desk, run, new Set(['luis']));
  assert.match(r.twiml, /<Record /);
  assert.doesNotMatch(r.twiml, /<Dial/);
  const inbox = desk.snapshot().inbox;
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].kind, 'missed_call');
  assert.match(inbox[0].detail.why, /offline/);
});

test('[missed] two reps claim at the same instant on two connections: one winner, the other learns who', () => {
  const dir = mkdtempSync(join(tmpdir(), 'desk-'));
  const file = join(dir, 'desk.db');
  const a = makeDesk(file);
  const b = makeDesk(file);
  a.desk.db.tx(() => a.desk.ingestForm(DENISE));
  a.desk.db.tx(() => a.desk.openTask('missed_call', CA, 1, {}));
  const id = a.desk.db.one('SELECT id FROM tasks').id;
  const r1 = a.desk.db.tx(() => a.desk.claim(id, 'dana'));
  const r2 = b.desk.db.tx(() => b.desk.claim(id, 'luis'));
  assert.equal([r1.ok, r2.ok].filter(Boolean).length, 1);
  assert.equal(r2.takenBy, 'dana');
  assert.equal(r2.msg, 'Taken by Dana');
  assert.equal(b.desk.task(id).owner, 'dana');
  assert.equal(b.desk.task(id).state, 'open');
});

test('[missed] the desk restarts after saving a missed call but before telling the screens: the reconnecting screen gets it once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'desk-'));
  const file = join(dir, 'desk.db');
  const first = makeDesk(file);
  first.desk.db.tx(() => first.desk.ingestForm(DENISE));
  const cursor = first.desk.lastSeq();
  await first.run.send('voice', { ...base, CallStatus: 'ringing' }, ALL);
  await first.run.send('dial-action', dial, ALL);
  // no broadcast happened; the object is gone
  const again = makeDesk(file);
  const evs = again.desk.eventsSince(cursor).filter((e) => e.kind === 'task.opened');
  assert.equal(evs.length, 1);
  assert.equal(again.desk.snapshot().inbox.length, 1);
  assert.equal(again.desk.eventsSince(again.desk.lastSeq()).length, 0);
});

test('[missed] the whole simulated morning plays through and ends as the page says', async () => {
  const { desk, S } = await playMorning();
  const missed = desk.db.one("SELECT * FROM tasks WHERE kind = 'missed_call' AND ref_sid = ?", S.ca);
  assert.equal(missed.state, 'open');
  assert.equal(missed.owner, 'dana');
  assert.equal(missed.voicemail_secs, 41);
  assert.equal(n(desk, "SELECT COUNT(*) AS n FROM tasks WHERE kind = 'missed_call'"), 1);
  const denise = desk.db.one("SELECT lead_id FROM calls WHERE call_sid = ?", S.ca).lead_id;
  assert.equal(desk.leadCard(denise).people.length, 2);
  assert.equal(n(desk, "SELECT COUNT(*) AS n FROM contacts WHERE name = 'Denise Wojcik'"), 1);
  const reply = desk.db.one("SELECT status FROM messages WHERE direction = 'outbound' AND lead_id = ?", denise);
  assert.equal(reply.status, 'delivered');
  const gail = desk.db.one("SELECT * FROM tasks WHERE kind = 'sms_failed'");
  assert.equal(JSON.parse(gail.detail).errorCode, '30034');
  const q = desk.queue('dana');
  assert.match(q[0].reason, /^Promised callback 9:30/);
  assert.match(q[1].reason, /^Missed call 9:12, Google Ads line/);
  assert.equal(desk.meta('waiting'), 'done');
  assert.equal(desk.orphans(), 0);
});

test('[missed] the live replay passes', async () => {
  const { desk, run } = makeDesk();
  const r = await missedCalls(desk, run);
  assert.ok(r.pass, JSON.stringify(r.lines, null, 1));
});

test('[missed] the seller hangs up while the rep\'s phone rings and no dial result comes: the rep\'s phone status still opens the missed call', async () => {
  const { desk, run } = makeDesk();
  await ringing(desk, run);
  await run.send('call-status', leg('initiated', 0), ALL);
  await run.send('call-status', leg('ringing', 1), ALL);
  await run.send('call-status', leg('canceled', 2), ALL);
  await run.send('call-status', { ...base, CallStatus: 'completed', CallDuration: '9' }, ALL);
  const t = desk.db.all("SELECT * FROM tasks WHERE kind = 'missed_call'");
  assert.equal(t.length, 1);
  assert.equal(t[0].state, 'open');
  assert.equal(t[0].ref_sid, CA);
  await run.send('dial-action', { ...dial, DialCallStatus: 'canceled' }, ALL);
  assert.equal(n(desk, "SELECT COUNT(*) AS n FROM tasks WHERE kind = 'missed_call'"), 1);
});

test('[missed] the rep answers: the rep\'s phone going "completed" opens nothing', async () => {
  const { desk, run } = makeDesk();
  await ringing(desk, run);
  for (const [s, i] of [['initiated', 0], ['ringing', 1], ['in-progress', 2], ['completed', 3]]) await run.send('call-status', leg(s, i), ALL);
  await run.send('call-status', { ...base, CallStatus: 'completed' }, ALL);
  assert.equal(n(desk, 'SELECT COUNT(*) AS n FROM tasks'), 0);
});

test('[missed] the assigned rep is offline at 9:12: voicemail, a missed call, and no ringing or dial result in the webhook log', async () => {
  const { desk, S } = await playMorning({ online: () => new Set(['luis']) });
  const t = desk.db.one("SELECT * FROM tasks WHERE kind = 'missed_call' AND ref_sid = ?", S.ca);
  assert.match(JSON.parse(t.detail).why, /offline/);
  assert.equal(t.voicemail_secs, 41);
  assert.equal(n(desk, "SELECT COUNT(*) AS n FROM wire WHERE hook = 'dial-action'"), 0);
  assert.equal(desk.db.one('SELECT leg_status FROM calls WHERE call_sid = ?', S.ca).leg_status, null);
});

test('[missed] Luis takes the missed call on Dana\'s lead: it tops Luis\'s next calls and drops to the bottom of Dana\'s, saying who has it', async () => {
  const { desk, S } = await playMorning({ claimAs: 'luis' });
  const lead = desk.db.one('SELECT lead_id FROM calls WHERE call_sid = ?', S.ca).lead_id;
  assert.equal(desk.db.one('SELECT assigned_rep FROM leads WHERE id = ?', lead).assigned_rep, 'dana');
  const lq = desk.queue('luis');
  assert.equal(lq[0].leadId, lead);
  assert.match(lq[0].reason, /^Missed call 9:12/);
  const dq = desk.queue('dana');
  const i = dq.findIndex((q) => q.leadId === lead);
  assert.equal(i, dq.length - 1);
  assert.match(dq[i].reason, /^Luis has the missed call/);
});

test('[missed] a visit opens at 9:12 with Denise\'s missed call on every desk, waiting for a claim, then plays on', async () => {
  const { desk, S } = await playMorning({ prePlay: true, claimAs: 'luis' });
  const t = desk.db.one("SELECT * FROM tasks WHERE kind = 'missed_call' AND ref_sid = ?", S.ca);
  assert.equal(t.owner, 'luis');
  assert.equal(t.voicemail_secs, 41);
  assert.equal(desk.meta('waiting'), 'done');
  const { desk: d2, run } = makeDesk();
  d2.db.tx(() => seed(d2));
  const scene = new Scene(d2, run, { schedule: () => {}, online: () => new Set() });
  await scene.prePlay();
  assert.equal(d2.meta('waiting'), 'claim');
  const inbox = d2.snapshot().inbox;
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].kind, 'missed_call');
  assert.equal(inbox[0].seller, 'Denise Wojcik');
  assert.doesNotMatch(inbox[0].detail.why, /offline/);
});

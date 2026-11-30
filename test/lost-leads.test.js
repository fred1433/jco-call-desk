// Card "A lead that never makes it into the CRM".
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDesk, ALL, n } from './helpers.js';
import { lostLeads } from '../src/lab.js';
import { DENISE, RAY } from '../src/sim.js';

test('[lost] zero calls, texts or forms without a lead, over 400 random arrivals', async () => {
  const { desk, run } = makeDesk();
  let x = 7; const rnd = (k) => { x = (x * 1103515245 + 12345) % 2147483648; return x % k; };
  const phones = ['586-555-01', '', 'call me', '+44 20 7946 0000', ...Array.from({ length: 30 }, (_, i) => `(586) 555-01${String(i + 10).padStart(2, '0')}`)];
  const streets = [null, '', 'no idea', ...Array.from({ length: 20 }, (_, i) => `${100 + i} Quillmoor Ct`)];
  for (let i = 0; i < 400; i++) {
    const ph = phones[rnd(phones.length)];
    const kind = rnd(3);
    if (kind === 0) desk.db.tx(() => desk.ingestForm({ name: rnd(5) ? `Seller ${i}` : '', phone: ph, street: streets[rnd(streets.length)], city: rnd(4) ? 'Warren' : '' }));
    else if (kind === 1) await run.send('voice', { CallSid: `CA${String(i).padStart(32, '0')}`, From: ph || 'anonymous', To: rnd(2) ? '+15865550100' : '+15865550101', CallStatus: 'ringing' }, ALL);
    else await run.send('sms-in', { MessageSid: `SM${String(i).padStart(32, '0')}`, From: ph || 'anonymous', To: '+15865550100', Body: 'hi' }, ALL);
  }
  assert.equal(desk.orphans(), 0);
  assert.ok(n(desk, 'SELECT COUNT(*) AS n FROM leads') > 30);
});

test('[lost] closing a text thread seen at version N is refused when text N+1 has arrived', async () => {
  const { desk, run } = makeDesk();
  desk.db.tx(() => desk.ingestForm({ name: 'Irene Holt', phone: '248-555-0122', street: '5 Lark Ct', city: 'Warren' }));
  await run.send('sms-in', { MessageSid: 'SM' + '1'.repeat(32), From: '+12485550122', To: '+15865550100', Body: 'Still buying?' }, ALL);
  const t = desk.db.one("SELECT * FROM tasks WHERE kind = 'sms'");
  desk.claim(t.id, 'dana');
  const seen = desk.task(t.id).version;
  await run.send('sms-in', { MessageSid: 'SM' + '2'.repeat(32), From: '+12485550122', To: '+15865550100', Body: 'Call after 5 please' }, ALL);
  const r = desk.handle(t.id, 'dana', seen);
  assert.equal(r.ok, false);
  assert.equal(r.stale, true);
  assert.equal(desk.task(t.id).state, 'open');
  assert.equal(n(desk, "SELECT COUNT(*) AS n FROM tasks WHERE kind = 'sms' AND state = 'open'"), 1);
  assert.equal(desk.handle(t.id, 'dana', desk.task(t.id).version).ok, true);
});

test('[lost] "delivered" never closes the task', async () => {
  const { desk, run } = makeDesk();
  desk.db.tx(() => desk.ingestForm({ name: 'Irene Holt', phone: '248-555-0122', street: '5 Lark Ct', city: 'Warren' }));
  await run.send('sms-in', { MessageSid: 'SM' + '3'.repeat(32), From: '+12485550122', To: '+15865550101', Body: 'Hello?' }, ALL);
  const t = desk.db.one("SELECT * FROM tasks WHERE kind = 'sms'");
  const sid = 'SM' + '4'.repeat(32);
  assert.ok(desk.reply(t.id, 'luis', 'Hi Irene', sid).ok);
  for (const s of ['sent', 'delivered', 'read']) await run.send('sms-status', { MessageSid: sid, MessageStatus: s }, ALL);
  assert.equal(desk.task(t.id).state, 'open');
  assert.equal(desk.db.one('SELECT status FROM messages WHERE message_sid = ?', sid).status, 'read');
});

test('[lost] the live replay passes', async () => {
  const { desk, run } = makeDesk();
  const r = await lostLeads(desk, run);
  assert.ok(r.pass, JSON.stringify(r.lines, null, 1));
});

test('[lost] a new text after the reply reopens the thread: it can be answered again', async () => {
  const { desk, run } = makeDesk();
  desk.db.tx(() => desk.ingestForm({ name: 'Irene Holt', phone: '248-555-0122', street: '5 Lark Ct', city: 'Warren' }));
  await run.send('sms-in', { MessageSid: 'SM' + 'a'.repeat(32), From: '+12485550122', To: '+15865550101', Body: 'Still buying?' }, ALL);
  const t = desk.db.one("SELECT * FROM tasks WHERE kind = 'sms'");
  assert.ok(desk.reply(t.id, 'dana', 'Yes', 'SM' + 'b'.repeat(32)).ok);
  await run.send('sms-in', { MessageSid: 'SM' + 'c'.repeat(32), From: '+12485550122', To: '+15865550101', Body: 'What about Friday?' }, ALL);
  assert.equal(desk.snapshot().inbox[0].reply, null);
  assert.equal(desk.reply(t.id, 'dana', 'Friday works', 'SM' + 'd'.repeat(32)).ok, true);
});

test('[lost] two heirs text about the same house: two threads, each under its sender, each reply to its own number', async () => {
  const { desk, run } = makeDesk();
  desk.db.tx(() => desk.ingestForm(DENISE));
  desk.db.tx(() => desk.ingestForm(RAY));
  await run.send('sms-in', { MessageSid: 'SM' + 'e'.repeat(32), From: '+15865550142', To: '+15865550101', Body: 'Texting is easier.' }, ALL);
  await run.send('sms-in', { MessageSid: 'SM' + 'f'.repeat(32), From: '+12485550187', To: '+15865550101', Body: 'Ray here, the brother.' }, ALL);
  const inbox = desk.snapshot().inbox.filter((t) => t.kind === 'sms');
  assert.deepEqual(inbox.map((t) => t.seller), ['Denise Wojcik', 'Ray Wojcik']);
  desk.reply(inbox[1].id, 'luis', 'Hi Ray', 'SM' + '1'.repeat(32));
  desk.reply(inbox[0].id, 'dana', 'Hi Denise', 'SM' + '2'.repeat(32));
  assert.equal(desk.db.one('SELECT to_e164 FROM messages WHERE message_sid = ?', 'SM' + '1'.repeat(32)).to_e164, '+12485550187');
  assert.equal(desk.db.one('SELECT to_e164 FROM messages WHERE message_sid = ?', 'SM' + '2'.repeat(32)).to_e164, '+15865550142');
});

test('[lost] a caller to match cannot be closed unmatched; filing it on a house ties the call; a match closed anyway counts as lost', async () => {
  const { desk, run } = makeDesk();
  const pat = desk.db.tx(() => desk.ingestForm({ name: 'Pat Lisk', phone: '586-555-0190', street: '77 Emberline Ct', city: 'Warren' }));
  desk.db.tx(() => desk.ingestForm({ name: 'Sam Lisk', phone: '(586) 555-0190', street: '902 Halvering Ave', city: 'Redford' }));
  const CA1 = 'CA' + 'e'.repeat(32);
  await run.send('voice', { CallSid: CA1, From: '+15865550190', To: '+15865550100', CallStatus: 'ringing' }, ALL);
  const t = desk.db.one("SELECT * FROM tasks WHERE kind = 'match'");
  assert.ok(desk.claim(t.id, 'dana').ok);
  const h = desk.handle(t.id, 'dana', desk.task(t.id).version);
  assert.equal(h.ok, false);
  assert.equal(desk.task(t.id).state, 'open');
  assert.equal(desk.link(t.id, 'dana', pat.leadId).ok, true);
  assert.equal(desk.db.one('SELECT lead_id FROM calls WHERE call_sid = ?', CA1).lead_id, pat.leadId);
  assert.equal(desk.task(t.id).state, 'handled');
  assert.equal(desk.orphans(), 0);
  await run.send('voice', { CallSid: 'CA' + 'd'.repeat(32), From: '+15865550190', To: '+15865550100', CallStatus: 'ringing' }, ALL);
  desk.db.run("UPDATE tasks SET state = 'handled' WHERE kind = 'match' AND state = 'open'");
  assert.equal(desk.orphans(), 1);
});

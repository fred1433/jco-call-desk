// Card "The same seller ends up on file twice".
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDesk, ALL, n } from './helpers.js';
import { duplicates } from '../src/lab.js';
import { toE164, addressKey } from '../src/norm.js';
import { DENISE, RAY } from '../src/sim.js';

const call = (CallSid, From, To = '+15865550101') => ({ CallSid, From, To, CallStatus: 'ringing', AccountSid: 'AC1', Direction: 'inbound' });

test('[duplicates] one number typed five ways is one number', () => {
  for (const raw of ['586.555.0142', '(586) 555-0142', '+1 586-555-0142', '1-586-555-0142', '5865550142']) assert.equal(toE164(raw), '+15865550142');
  assert.equal(toE164('586-555-01'), null);
});

test('[duplicates] the form, then a call from the same number in another format: one seller, not two', async () => {
  const { desk, run } = makeDesk();
  const f = desk.db.tx(() => desk.ingestForm(DENISE));
  await run.send('voice', call('CA' + '1'.repeat(32), '+15865550142'), ALL);
  assert.equal(n(desk, 'SELECT COUNT(*) AS n FROM contacts'), 1);
  assert.equal(desk.db.one('SELECT lead_id FROM calls').lead_id, f.leadId);
  const again = desk.db.tx(() => desk.ingestForm({ ...DENISE, phone: '+1 (586) 555-0142' }));
  assert.equal(again.contactId, f.contactId);
  assert.equal(n(desk, 'SELECT COUNT(*) AS n FROM leads'), 1);
});

test('[duplicates] a second heir with another number joins the same house, address typed differently', () => {
  const { desk } = makeDesk();
  assert.equal(addressKey('1418 Quillmoor Ct.', 'Roseville'), addressKey('1418 QUILLMOOR COURT', 'roseville'));
  const a = desk.db.tx(() => desk.ingestForm(DENISE));
  const b = desk.db.tx(() => desk.ingestForm(RAY));
  assert.equal(b.houseId, a.houseId);
  assert.notEqual(b.contactId, a.contactId);
  assert.equal(b.leadId, a.leadId);
  assert.equal(desk.leadCard(a.leadId).people.length, 2);
});

test('[duplicates] a number shared by two sellers on two houses shows both and merges nobody', async () => {
  const { desk, run } = makeDesk();
  desk.db.tx(() => desk.ingestForm({ name: 'Pat Lisk', phone: '586-555-0190', street: '77 Emberline Ct', city: 'Warren' }));
  desk.db.tx(() => desk.ingestForm({ name: 'Sam Lisk', phone: '(586) 555-0190', street: '902 Halvering Ave', city: 'Redford' }));
  assert.equal(n(desk, 'SELECT COUNT(*) AS n FROM contacts'), 2);
  const r = await run.send('voice', call('CA' + '2'.repeat(32), '+15865550190'), ALL);
  assert.match(r.verdict, /2 possible matches/);
  const t = desk.db.one("SELECT * FROM tasks WHERE kind = 'match'");
  assert.equal(JSON.parse(t.detail).candidates.length, 2);
  assert.equal(desk.db.one('SELECT lead_id FROM calls').lead_id, null);
  assert.equal(n(desk, 'SELECT COUNT(*) AS n FROM contacts'), 2);
});

test('[duplicates] the live replay passes', async () => {
  const { desk, run } = makeDesk();
  const r = await duplicates(desk, run);
  assert.ok(r.pass, JSON.stringify(r.lines, null, 1));
});

test('[duplicates] an unknown caller, then the form from the same number: the address completes the same lead, never a second one', async () => {
  const { desk, run } = makeDesk();
  await run.send('voice', call('CA' + '3'.repeat(32), '+15865550142'), ALL);
  const first = desk.db.one('SELECT lead_id FROM calls').lead_id;
  const f = desk.db.tx(() => desk.ingestForm(DENISE));
  assert.equal(f.leadId, first);
  assert.equal(n(desk, 'SELECT COUNT(*) AS n FROM leads'), 1);
  assert.equal(n(desk, 'SELECT COUNT(*) AS n FROM houses'), 1);
  const card = desk.leadCard(first);
  assert.equal(card.street, DENISE.street);
  assert.equal(card.people.length, 1);
  assert.equal(card.people[0].name, DENISE.name);
  await run.send('voice', call('CA' + '4'.repeat(32), '+15865550142'), ALL);
  assert.equal(desk.db.one('SELECT lead_id FROM calls WHERE call_sid = ?', 'CA' + '4'.repeat(32)).lead_id, first);
  assert.equal(desk.orphans(), 0);
});

test('[duplicates] a text before the form, and an heir who calls before giving the address of a house already on file: one lead per house', async () => {
  const { desk, run } = makeDesk();
  await run.send('sms-in', { MessageSid: 'SM' + '8'.repeat(32), From: '+15865550142', To: '+15865550101', Body: 'Do you buy houses?' }, ALL);
  const f = desk.db.tx(() => desk.ingestForm(DENISE));
  assert.equal(n(desk, 'SELECT COUNT(*) AS n FROM leads'), 1);
  assert.equal(desk.db.one('SELECT lead_id FROM messages').lead_id, f.leadId);
  const RAYCALL = 'CA' + '5'.repeat(32);
  await run.send('voice', call(RAYCALL, '+12485550187'), ALL);
  await run.send('dial-action', { ...call(RAYCALL, '+12485550187'), CallStatus: 'in-progress', DialCallStatus: 'no-answer', DialBridged: 'false' }, ALL);
  assert.equal(n(desk, 'SELECT COUNT(*) AS n FROM leads'), 2);
  const r = desk.db.tx(() => desk.ingestForm(RAY));
  assert.equal(r.leadId, f.leadId);
  assert.equal(n(desk, 'SELECT COUNT(*) AS n FROM leads'), 1);
  assert.equal(n(desk, 'SELECT COUNT(*) AS n FROM houses'), 1);
  assert.equal(desk.db.one('SELECT lead_id FROM calls WHERE call_sid = ?', RAYCALL).lead_id, f.leadId);
  assert.equal(desk.db.one("SELECT lead_id FROM tasks WHERE kind = 'missed_call'").lead_id, f.leadId);
  assert.equal(desk.leadCard(f.leadId).people.length, 2);
  assert.equal(desk.orphans(), 0);
});

test('[duplicates] one seller with two houses calls: both houses are shown, none is picked in silence', async () => {
  const { desk, run } = makeDesk();
  desk.db.tx(() => desk.ingestForm({ name: 'Pat Lisk', phone: '586-555-0190', street: '77 Emberline Ct', city: 'Warren' }));
  desk.db.tx(() => desk.ingestForm({ name: 'Pat Lisk', phone: '586-555-0190', street: '902 Halvering Ave', city: 'Redford' }));
  assert.equal(n(desk, 'SELECT COUNT(*) AS n FROM contacts'), 1);
  const r = await run.send('voice', call('CA' + '6'.repeat(32), '+15865550190'), ALL);
  assert.match(r.verdict, /2 possible matches/);
  assert.equal(desk.db.one('SELECT lead_id FROM calls').lead_id, null);
  const t = desk.db.one("SELECT * FROM tasks WHERE kind = 'match'");
  assert.deepEqual(JSON.parse(t.detail).candidates.map((c) => c.street).sort(), ['77 Emberline Ct', '902 Halvering Ave']);
});

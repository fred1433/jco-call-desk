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

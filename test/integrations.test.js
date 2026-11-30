// Card "The phone system and the CRM fall out of step".
import test from 'node:test';
import assert from 'node:assert/strict';
import twilio from 'twilio';
import { makeDesk, ALL, n } from './helpers.js';
import { integrations } from '../src/lab.js';
import { computeSignature, isValidSignature } from '../src/signature.js';
import { DEMO_TOKEN, publicBase } from '../src/runner.js';
import { DENISE } from '../src/sim.js';
import { hm } from '../src/desk.js';

const URL_ = `${publicBase('testsession01')}/twilio/voice`;
const P = { AccountSid: 'AC1', CallSid: 'CA' + '9'.repeat(32), CallStatus: 'ringing', From: '+15865550142', To: '+15865550101', Direction: 'inbound' };

test('[integrations] our signature equals the one Twilio\'s own Node SDK computes and accepts', async () => {
  let x = 3; const rnd = () => { x = (x * 69069 + 1) % 4294967296; return x; };
  for (let i = 0; i < 200; i++) {
    const params = {};
    for (let k = 0; k < 1 + (rnd() % 8); k++) params[`K${rnd() % 50}${'ab'[rnd() % 2]}`] = `v ${rnd()}&=+é/${'?#'[rnd() % 2]}`;
    const url = `https://theaipipe.com/demos/jco-call-desk/api/s/s${rnd() % 999}/twilio/voice${i % 3 ? '' : '?x=1&y=2'}`;
    const ours = await computeSignature(DEMO_TOKEN, url, params);
    assert.equal(ours, twilio.getExpectedTwilioSignature(DEMO_TOKEN, url, params));
    assert.ok(twilio.validateRequest(DEMO_TOKEN, ours, url, params));
    const theirs = twilio.getExpectedTwilioSignature(DEMO_TOKEN, url, params);
    assert.ok(await isValidSignature(DEMO_TOKEN, url, params, theirs));
  }
});

test('[integrations] valid signature accepted; missing or tampered refused, and refused requests write nothing', async () => {
  const { desk, run } = makeDesk();
  desk.db.tx(() => desk.ingestForm(DENISE));
  assert.equal((await run.send('voice', P, ALL, { unsigned: true })).status, 403);
  const sig = await computeSignature(DEMO_TOKEN, URL_, P);
  assert.equal((await run.receive('voice', { ...P, From: '+15865550199' }, sig, ALL)).status, 403);
  assert.equal((await run.receive('voice', P, sig.slice(0, -2) + 'AA', ALL)).status, 403);
  assert.equal(n(desk, 'SELECT COUNT(*) AS n FROM calls'), 0);
  assert.equal(n(desk, 'SELECT COUNT(*) AS n FROM webhook_keys'), 0);
  assert.equal((await run.receive('voice', P, sig, ALL)).status, 200);
  assert.equal(n(desk, 'SELECT COUNT(*) AS n FROM calls'), 1);
});

test('[integrations] the signature is checked on the public https address: signed for http:// or without the path prefix is refused', async () => {
  const { desk, run } = makeDesk();
  desk.db.tx(() => desk.ingestForm(DENISE));
  for (const bad of [URL_.replace('https://', 'http://'), URL_.replace('/demos/jco-call-desk', ''), 'https://desk/twilio/voice']) {
    const sig = await computeSignature(DEMO_TOKEN, bad, P);
    assert.equal((await run.receive('voice', P, sig, ALL)).status, 403, bad);
  }
  assert.equal((await run.receive('voice', P, await computeSignature(DEMO_TOKEN, URL_, P), ALL)).status, 200);
});

test('[integrations] "completed" before "ringing" stays completed; "delivered" before "sent" stays delivered', async () => {
  const { desk, run } = makeDesk();
  desk.db.tx(() => desk.ingestForm(DENISE));
  await run.send('voice', P, ALL);
  await run.send('call-status', { ...P, CallStatus: 'completed', SequenceNumber: '3' }, ALL);
  await run.send('call-status', { ...P, CallStatus: 'ringing', SequenceNumber: '1' }, ALL);
  await run.send('call-status', { ...P, CallStatus: 'in-progress' }, ALL);
  assert.equal(desk.db.one('SELECT status FROM calls').status, 'completed');
  // Two guards, each tested alone: SequenceNumber order between live states, and terminal states that absorb.
  const P2 = { ...P, CallSid: 'CA' + '8'.repeat(32) };
  await run.send('voice', P2, ALL);
  await run.send('call-status', { ...P2, CallStatus: 'in-progress', SequenceNumber: '2' }, ALL);
  await run.send('call-status', { ...P2, CallStatus: 'ringing', SequenceNumber: '1' }, ALL);
  assert.equal(desk.db.one('SELECT status FROM calls WHERE call_sid = ?', P2.CallSid).status, 'in-progress');
  const P3 = { ...P, CallSid: 'CA' + '7'.repeat(32) };
  await run.send('voice', P3, ALL);
  await run.send('call-status', { ...P3, CallStatus: 'completed' }, ALL);
  await run.send('call-status', { ...P3, CallStatus: 'ringing', SequenceNumber: '1' }, ALL);
  assert.equal(desk.db.one('SELECT status FROM calls WHERE call_sid = ?', P3.CallSid).status, 'completed');
  await run.send('sms-in', { MessageSid: 'SM' + '5'.repeat(32), From: '+15865550142', To: '+15865550101', Body: 'hi' }, ALL);
  const t = desk.db.one("SELECT id FROM tasks WHERE kind = 'sms'");
  const sid = 'SM' + '6'.repeat(32);
  desk.reply(t.id, 'dana', 'hello', sid);
  await run.send('sms-status', { MessageSid: sid, MessageStatus: 'delivered' }, ALL);
  await run.send('sms-status', { MessageSid: sid, MessageStatus: 'sent' }, ALL);
  await run.send('sms-status', { MessageSid: sid, MessageStatus: 'queued' }, ALL);
  assert.equal(desk.db.one('SELECT status FROM messages WHERE message_sid = ?', sid).status, 'delivered');
});

test('[integrations] a webhook delivered twice is applied once and answered the same way', async () => {
  const { desk, run } = makeDesk();
  desk.db.tx(() => desk.ingestForm(DENISE));
  const a = await run.send('voice', P, ALL);
  const b = await run.send('voice', P, ALL);
  assert.equal(b.verdict, 'duplicate');
  assert.equal(a.twiml, b.twiml);
  assert.equal(desk.eventsSince(0).filter((e) => e.kind === 'call.incoming').length, 1);
});

test('[integrations] an undelivered text carries error 30034 and is flagged until a rep handles it', async () => {
  const { desk, run } = makeDesk();
  const f = desk.db.tx(() => desk.ingestForm(DENISE));
  const sid = 'SM' + '7'.repeat(32);
  desk.sendText(f.leadId, 'luis', '+15865550142', '+15865550100', 'Hi', sid);
  await run.send('sms-status', { MessageSid: sid, MessageStatus: 'undelivered', ErrorCode: '30034' }, ALL);
  const t = desk.db.one("SELECT * FROM tasks WHERE kind = 'sms_failed'");
  assert.equal(JSON.parse(t.detail).errorCode, '30034');
  assert.equal(t.state, 'open');
});

test('[integrations] the live replay passes', async () => {
  const { desk, run } = makeDesk();
  const r = await integrations(desk, run);
  assert.ok(r.pass, JSON.stringify(r.lines, null, 1));
});

test('[integrations] times read in Detroit time, winter and summer alike', () => {
  assert.equal(hm(Date.UTC(2026, 11, 1, 14, 12)), '9:12');
  assert.equal(hm(Date.UTC(2026, 6, 1, 13, 12)), '9:12');
});

test('[integrations] a caller who hangs up without a message: the log says so, and the missed call stays open', async () => {
  const { desk, run } = makeDesk();
  desk.db.tx(() => desk.ingestForm(DENISE));
  await run.send('voice', P, ALL);
  await run.send('dial-action', { ...P, CallStatus: 'in-progress', DialCallStatus: 'no-answer', DialBridged: 'false' }, ALL);
  const r = await run.send('record-action', { ...P, CallStatus: 'completed', RecordingDuration: '0', Digits: 'hangup' }, ALL);
  assert.match(r.verdict, /No voicemail/);
  assert.equal(desk.db.one("SELECT state FROM tasks WHERE kind = 'missed_call'").state, 'open');
});

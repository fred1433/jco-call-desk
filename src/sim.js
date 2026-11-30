// The simulated morning. Every seller, number and street here is fictional (numbers in the 555-01xx range).
// Webhook parameters follow Twilio's docs: Dial action (DialCallStatus, DialCallSid, DialBridged),
// call progress (CallStatus, SequenceNumber), <Record> action and recordingStatusCallback, inbound SMS, MessageStatus.
import { BASE } from './desk.js';
import { ACCOUNT, newSid } from './runner.js';

export const MAIN = '+15865550100';
export const ADS = '+15865550101';
export const T = (h, m, s = 0) => BASE + ((h - 8) * 60 + m) * 60e3 + s * 1e3;
const DAY = 86400e3;

export const DENISE = { name: 'Denise Wojcik', phone: '586.555.0142', street: '1418 Quillmoor Ct', city: 'Roseville', county: 'Macomb County', situation: 'Inherited a house' };
export const RAY = { name: 'Ray Wojcik', phone: '(248) 555-0187', street: '1418 QUILLMOOR COURT', city: 'Roseville', county: 'Macomb County', situation: 'Inherited a house' };

const SEEDS = [
  { at: BASE - 1 * DAY, rep: 'dana', attempts: 1, callback: T(9, 30), source: 'Google Ads line',
    form: { name: 'Ron Ostrowski', phone: '313-555-0119', street: '15530 Hasselvane St', city: 'Redford', county: 'Wayne County', situation: 'Behind on payments' } },
  { at: BASE - 3 * DAY, rep: 'dana', attempts: 2, source: 'Main line',
    form: { name: 'Theresa Mack', phone: '810-555-0163', street: '640 Brindlewood Ave', city: 'Port Huron', county: 'St. Clair County', situation: 'Tired landlord' } },
  { at: BASE - 2 * DAY, rep: 'luis', attempts: 2, source: 'Main line', gail: true,
    form: { name: 'Gail Brennan', phone: '586-555-0175', street: '2207 Tollerbee Dr', city: 'Warren', county: 'Macomb County', situation: 'Tired landlord' } },
  { at: T(7, 55), rep: 'luis', attempts: 0, source: 'Website form',
    form: { name: 'Andre Pullman', phone: '248-555-0131', street: '29814 Corvane Rd', city: 'Southfield', county: 'Oakland County', situation: 'Behind on payments' } },
  { at: BASE - 5 * DAY, rep: 'luis', attempts: 3, source: 'Main line',
    form: { name: 'Mary Jo Lisk', phone: '586-555-0158', street: '8121 Marrowfield St', city: 'Roseville', county: 'Macomb County', situation: 'Inherited a house' } },
];

// Leads already on the desk before the morning starts. Written through the same form path as any lead.
export function seed(desk) {
  for (const s of SEEDS) {
    desk.setMeta('clock', s.at);
    const r = desk.ingestForm(s.form);
    desk.db.run('UPDATE leads SET assigned_rep = ?, attempts = ?, callback_due = ?, source = ?, last_source = ?, created_at = ?, last_touch = ? WHERE id = ?',
      s.rep, s.attempts, s.callback || null, s.source, s.source, s.at, s.at, r.leadId);
    if (s.gail) desk.setMeta('gail', JSON.stringify({ leadId: r.leadId, e164: r.e164 }));
  }
  desk.db.run('DELETE FROM wire');
  desk.db.run('DELETE FROM events');
  desk.db.run("DELETE FROM meta WHERE k IN ('focus', 'beat', 'waiting')");
  desk.setMeta('clock', T(8, 40));
  const sids = { ca: newSid('CA'), leg: newSid('CA'), re: newSid('RE'), sm: newSid('SM'), gail: newSid('SM') };
  desk.setMeta('sids', JSON.stringify(sids));
}

const call = (sid, from, to, status) => ({ AccountSid: ACCOUNT, ApiVersion: '2010-04-01', CallSid: sid, CallStatus: status, Direction: 'inbound', From: from, To: to });

// A beat is a list of steps; `d` is the pause in ms before the step. Steps that wait for a person end a beat.
// Steps marked `leg` exist only if the seller's call rang a rep (<Dial>); a call sent straight to voicemail has none.
export function beatSteps(n, desk, extra = {}) {
  const S = JSON.parse(desk.meta('sids'));
  const recUrl = `https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT}/Recordings/${S.re}`;
  const leg = (status, seq) => ({ AccountSid: ACCOUNT, ApiVersion: '2010-04-01', CallSid: S.leg, ParentCallSid: S.ca, CallStatus: status,
    Direction: 'outbound-dial', From: '+15865550142', To: 'client:dana', SequenceNumber: String(seq) });
  const dial = { ...call(S.ca, '+15865550142', ADS, 'in-progress'), DialCallSid: S.leg, DialCallStatus: 'no-answer', DialCallDuration: '0', DialBridged: 'false' };
  switch (n) {
    case 1: return [{ d: 600, clock: T(8, 41) }, { d: 500, form: DENISE }, { d: 0, beat: 1 }];
    case 2: return [
      { d: 2600, clock: T(9, 12) },
      { d: 300, hook: 'voice', p: call(S.ca, '+15865550142', ADS, 'ringing') },
      { d: 700, hook: 'call-status', p: leg('initiated', 0), leg: true },
      { d: 0, beat: 2 }];
    case 3: return [
      { d: 4200, clock: T(9, 12, 30) },
      { d: 0, hook: 'call-status', p: leg('no-answer', 2), leg: true },
      { d: 800, hook: 'dial-action', p: dial, leg: true },
      { d: 1000, hook: 'call-status', p: leg('ringing', 1), leg: true },
      { d: 800, hook: 'dial-action', p: dial, leg: true },
      { d: 600, hook: 'dial-action', p: dial, leg: true },
      { d: 900, clock: T(9, 13, 20) },
      { d: 0, hook: 'record-action', p: { ...call(S.ca, '+15865550142', ADS, 'in-progress'), RecordingUrl: recUrl, RecordingDuration: '41', Digits: 'hangup' } },
      { d: 800, hook: 'recording', p: { AccountSid: ACCOUNT, CallSid: S.ca, RecordingSid: S.re, RecordingUrl: recUrl, RecordingStatus: 'completed', RecordingDuration: '41', RecordingChannels: '1', RecordingSource: 'RecordVerb' } },
      { d: 600, hook: 'recording', p: { AccountSid: ACCOUNT, CallSid: S.ca, RecordingSid: S.re, RecordingUrl: recUrl, RecordingStatus: 'completed', RecordingDuration: '41', RecordingChannels: '1', RecordingSource: 'RecordVerb' } },
      { d: 700, hook: 'call-status', p: { ...call(S.ca, '+15865550142', ADS, 'completed'), CallDuration: '58' } },
      { d: 0, beat: 3, wait: 'claim' }];
    case 4: return [{ d: 1800, clock: T(9, 16) }, { d: 300, form: RAY }, { d: 0, beat: 4 }];
    case 5: return [
      { d: 3000, clock: T(9, 18) },
      { d: 200, hook: 'sms-in', p: { AccountSid: ACCOUNT, ApiVersion: '2010-04-01', MessageSid: S.sm, SmsSid: S.sm, From: '+15865550142', To: ADS, Body: 'At work until 3. Texting is easier for me.', NumMedia: '0', NumSegments: '1' } },
      { d: 0, beat: 5 }];
    case 6: {
      const g = JSON.parse(desk.meta('gail'));
      return [
        { d: 2600, clock: T(9, 19) },
        { d: 200, text: { leadId: g.leadId, rep: 'luis', to: g.e164, from: MAIN, sid: S.gail, body: 'Hi Gail, Luis here. Is today still good to talk about the Tollerbee house?' } },
        { d: 1300, hook: 'sms-status', p: { AccountSid: ACCOUNT, MessageSid: S.gail, SmsSid: S.gail, MessageStatus: 'undelivered', ErrorCode: '30034', From: MAIN, To: g.e164 } },
        { d: 0, beat: 6, wait: 'reply' }];
    }
    case 7: {
      const st = (s) => ({ AccountSid: ACCOUNT, MessageSid: extra.sid, SmsSid: extra.sid, MessageStatus: s, From: ADS, To: '+15865550142' });
      return [
        { d: 800, hook: 'sms-status', p: st('sent') },
        { d: 1200, hook: 'sms-status', p: st('delivered') },
        { d: 800, hook: 'sms-status', p: st('sending') },
        { d: 3600, clock: T(9, 31) },
        { d: 0, beat: 7, wait: 'done' }];
    }
    default: return [];
  }
}

// Which person action moves the scene on.
export function nextBeatsAfter(desk, op, task, result) {
  const waiting = desk.meta('waiting');
  const S = JSON.parse(desk.meta('sids') || '{}');
  if (waiting === 'claim' && (op === 'claim' || op === 'reply') && task && task.kind === 'missed_call' && task.ref_sid === S.ca)
    return [...beatSteps(4, desk), ...beatSteps(5, desk), ...beatSteps(6, desk)];
  if (waiting === 'reply' && op === 'reply' && result.messageSid && task && task.ref_sid === S.sm) return beatSteps(7, desk, { sid: result.messageSid });
  return null;
}

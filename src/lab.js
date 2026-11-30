// The live replays behind "Run it on this session". Each one starts from an empty desk, runs real webhooks
// through the real signature check and the real desk, and reports what happened line by line.
// The Node tests run the same functions (test/*.test.js), then check more.
import { DENISE, RAY, ADS, MAIN } from './sim.js';
import { ACCOUNT, newSid } from './runner.js';
import { QUEUE_SQL, INBOX_SQL, BASE } from './desk.js';

const ALL = new Set(['dana', 'luis']);
const callP = (sid, from, to = ADS, status = 'ringing') => ({ AccountSid: ACCOUNT, ApiVersion: '2010-04-01', CallSid: sid, CallStatus: status, Direction: 'inbound', From: from, To: to });
const smsP = (sid, from, body, to = ADS) => ({ AccountSid: ACCOUNT, ApiVersion: '2010-04-01', MessageSid: sid, From: from, To: to, Body: body, NumMedia: '0' });
const count = (desk, t) => desk.db.one(`SELECT COUNT(*) AS n FROM ${t}`).n;

function report(lines) { return { lines, pass: lines.every((l) => l.ok !== false) }; }

export async function duplicates(desk, run) {
  const L = [];
  const f = desk.db.tx(() => desk.ingestForm(DENISE));
  L.push({ ok: f.e164 === '+15865550142', text: `Form: Denise types her number as "586.555.0142". Stored as ${f.e164}.` });
  const ca = newSid('CA');
  await run.send('voice', callP(ca, '+15865550142'), ALL);
  const c = desk.db.one('SELECT lead_id FROM calls WHERE call_sid = ?', ca);
  L.push({ ok: c.lead_id === f.leadId && count(desk, 'contacts') === 1, text: `She calls from +1 586 555 0142: her card opens. Sellers on file: ${count(desk, 'contacts')}.` });
  const r = desk.db.tx(() => desk.ingestForm(RAY));
  L.push({ ok: r.houseId === f.houseId && r.people === 2, text: `Her brother Ray fills the form from another phone and types "1418 QUILLMOOR COURT": same house, ${r.people} people on it.` });
  desk.db.tx(() => desk.ingestForm({ name: 'Pat Lisk', phone: '586-555-0190', street: '77 Emberline Ct', city: 'Warren', county: 'Macomb County' }));
  desk.db.tx(() => desk.ingestForm({ name: 'Sam Lisk', phone: '(586) 555-0190', street: '902 Halvering Ave', city: 'Redford', county: 'Wayne County' }));
  const ca2 = newSid('CA');
  const v = await run.send('voice', callP(ca2, '+15865550190', MAIN), ALL);
  const m = desk.db.one("SELECT detail FROM tasks WHERE kind = 'match' AND ref_sid = ?", ca2);
  const n = m ? JSON.parse(m.detail).candidates.length : 0;
  L.push({ ok: n === 2 && /possible matches/.test(v.verdict), text: `A number two sellers share (a family landline) calls: the desk shows "${n} possible matches" and merges nobody.` });
  const ca3 = newSid('CA');
  await run.send('voice', callP(ca3, '+13135550148', MAIN), ALL);
  const early = desk.db.one('SELECT lead_id FROM calls WHERE call_sid = ?', ca3).lead_id;
  const late = desk.db.tx(() => desk.ingestForm({ name: 'Joan Kowal', phone: '313-555-0148', street: '4410 Ashgrove St', city: 'Dearborn', county: 'Wayne County' }));
  L.push({ ok: late.leadId === early, text: `Joan calls before anyone knows her, then fills in the form: her address completes the lead her call opened (${late.leadId === early ? 'same lead' : 'a second lead'}).` });
  const people = count(desk, 'contacts'); const houses = count(desk, 'houses'); const leads = count(desk, 'leads');
  L.push({ ok: people === 5 && houses === 4 && leads === 4, text: `On file at the end: ${people} people, ${houses} houses, ${leads} leads, one per house. Expected 5, 4 and 4.` });
  return report(L);
}

export async function lostLeads(desk, run) {
  const L = [];
  const ca = newSid('CA');
  await run.send('voice', callP(ca, '+13135550166', MAIN), ALL);
  const c = desk.db.one('SELECT lead_id FROM calls WHERE call_sid = ?', ca);
  L.push({ ok: !!c.lead_id, text: 'A caller nobody knows rings the Main line: a lead is created on the spot ("address not given yet").' });
  const bad = desk.db.tx(() => desk.ingestForm({ name: 'Leon Dupree', phone: '586-555-01', street: '311 Wrenhollow St', city: 'Warren', county: 'Macomb County' }));
  const bl = desk.db.one('SELECT needs_check FROM leads WHERE id = ?', bad.leadId);
  L.push({ ok: !!bl.needs_check, text: `A form with a mistyped number ("586-555-01") is kept, flagged "${bl.needs_check}".` });
  const na = desk.db.tx(() => desk.ingestForm({ name: 'Irene Holt', phone: '248-555-0122' }));
  L.push({ ok: !!na.leadId, text: 'A form with no address is kept too: the house waits for its address.' });
  const sm1 = newSid('SM');
  await run.send('sms-in', smsP(sm1, '+12485550122', 'Is the offer still good?'), ALL);
  const t = desk.db.one("SELECT * FROM tasks WHERE kind = 'sms' AND ref_sid = ?", sm1);
  desk.db.tx(() => desk.claim(t.id, 'dana'));
  const seen = desk.task(t.id).version;
  await run.send('sms-in', smsP(newSid('SM'), '+12485550122', 'Actually call me after 5.'), ALL);
  const h = desk.db.tx(() => desk.handle(t.id, 'dana', seen));
  L.push({ ok: !h.ok && desk.task(t.id).state === 'open', text: `Dana closes the thread as she saw it; a new text landed a second earlier. Close refused: "${h.msg}"` });
  const o = desk.orphans();
  L.push({ ok: o === 0, text: `Calls, texts and forms without a lead: ${o}.` });
  return report(L);
}

export async function missedCalls(desk, run) {
  const L = [];
  const f = desk.db.tx(() => desk.ingestForm(DENISE));
  const rep = desk.db.one('SELECT assigned_rep FROM leads WHERE id = ?', f.leadId).assigned_rep;
  const other = rep === 'dana' ? 'luis' : 'dana';
  const cur = desk.lastSeq();
  const ca = newSid('CA');
  const v = await run.send('voice', callP(ca, '+15865550142'), new Set([other]));
  const t = desk.db.one("SELECT * FROM tasks WHERE kind = 'missed_call' AND ref_sid = ?", ca);
  L.push({ ok: !!t && t.state === 'open', text: `${rep === 'dana' ? 'Dana' : 'Luis'} has lost her connection when Denise calls: "${v.verdict}".` });
  await run.send('dial-action', { ...callP(ca, '+15865550142', ADS, 'in-progress'), DialCallStatus: 'no-answer', DialBridged: 'false' }, ALL);
  await run.send('call-status', { ...callP(ca, '+15865550142', ADS, 'completed'), CallDuration: '40' }, ALL);
  L.push({ ok: count(desk, 'tasks') === 1 && desk.task(t.id).state === 'open', text: 'Twilio then reports the call "completed". The missed call stays open: only a person closes it.' });
  const ev = desk.eventsSince(cur).filter((e) => e.kind === 'task.opened');
  L.push({ ok: ev.length === 1, text: `When the desk reconnects from where it left off, it receives the missed call ${ev.length === 1 ? 'once' : ev.length + ' times'}.` });
  const a = desk.db.tx(() => desk.claim(t.id, 'luis'));
  const b = desk.db.tx(() => desk.claim(t.id, 'dana'));
  const owner = desk.task(t.id).owner;
  L.push({ ok: a.ok !== b.ok && owner === 'luis' && b.msg === 'Taken by Luis', text: `Luis and Dana press "I've got it" at the same moment: Luis gets it, Dana sees "${b.msg}".` });
  const top = desk.queue('luis')[0];
  L.push({ ok: top && top.leadId === f.leadId, text: `The call moves to the top of Luis's next calls: "${top ? top.reason : 'nothing'}".` });
  desk.db.tx(() => desk.ingestForm({ name: 'Mina Doss', phone: '248-555-0136', street: '19 Pellston Ct', city: 'Troy', county: 'Oakland County' }));
  const ca2 = newSid('CA'); const leg2 = newSid('CA');
  await run.send('voice', callP(ca2, '+12485550136'), ALL);
  for (const [s, i] of [['initiated', 0], ['ringing', 1], ['canceled', 2]]) await run.send('call-status', { AccountSid: ACCOUNT, CallSid: leg2, ParentCallSid: ca2, CallStatus: s, SequenceNumber: String(i) }, ALL);
  await run.send('call-status', { ...callP(ca2, '+12485550136', ADS, 'completed'), CallDuration: '7' }, ALL);
  const m2 = desk.db.one("SELECT state FROM tasks WHERE kind = 'missed_call' AND ref_sid = ?", ca2);
  L.push({ ok: m2?.state === 'open', text: `Mina hangs up while the rep's phone still rings, and no dial result comes: the rep's phone status opens the missed call ${m2 ? 'anyway' : '(it did not)'}.` });
  return report(L);
}

export async function integrations(desk, run) {
  const L = [];
  desk.db.tx(() => desk.ingestForm(DENISE));
  const p = callP(newSid('CA'), '+15865550142');
  const before = count(desk, 'calls');
  const tries = [
    ['no signature', { unsigned: true }],
    ['a signature for other parameters', { signParams: { ...p, From: '+15865550199' } }],
    ['a signature made for http:// instead of https://', { signUrl: run.url('voice').replace('https://', 'http://') }],
    ['a signature made without /demos/jco-call-desk in the path', { signUrl: run.url('voice').replace('/demos/jco-call-desk', '') }],
  ];
  for (const [what, opt] of tries) {
    const r = await run.send('voice', p, ALL, opt);
    L.push({ ok: r.status === 403, text: `Webhook with ${what}: refused (${r.status}).` });
  }
  L.push({ ok: count(desk, 'calls') === before, text: 'Refused webhooks wrote nothing.' });
  const good = await run.send('voice', p, ALL);
  L.push({ ok: good.status === 200, text: 'The same webhook, signed like Twilio signs it: accepted (200).' });
  const leg = (s, n) => ({ AccountSid: ACCOUNT, CallSid: 'CA' + 'f'.repeat(32), ParentCallSid: p.CallSid, CallStatus: s, SequenceNumber: String(n) });
  await run.send('call-status', leg('completed', 3), ALL);
  const late = await run.send('call-status', leg('ringing', 1), ALL);
  const st = desk.db.one('SELECT leg_status FROM calls WHERE call_sid = ?', p.CallSid).leg_status;
  L.push({ ok: st === 'completed', text: `"completed" arrives before "ringing": the call stays "${st}" (${late.verdict.toLowerCase()}).` });
  const dial = { ...p, CallStatus: 'in-progress', DialCallStatus: 'no-answer', DialBridged: 'false' };
  for (let i = 0; i < 3; i++) await run.send('dial-action', dial, ALL);
  const n = desk.db.one("SELECT COUNT(*) AS n FROM tasks WHERE kind = 'missed_call'").n;
  L.push({ ok: n === 1, text: `The "nobody answered" webhook arrives three times: ${n} missed call on the desk.` });
  return report(L);
}

// Timing inside a Worker is not meaningful (its clock does not move during CPU work), so the live replay asks
// the live database how it will run the two queries; the p95 comes from the benchmark (tools/bench.mjs).
export function slowScreens(desk) {
  const L = [];
  const plan = (sql, ...a) => desk.db.all(`EXPLAIN QUERY PLAN ${sql}`, ...a).map((r) => r.detail).join(' / ');
  const q = plan(QUEUE_SQL, 'dana', BASE, 8).split(' / ');
  const i = plan(INBOX_SQL, 50).split(' / ');
  const qi = q.find((d) => /idx_leads_rep_active/.test(d));
  const ii = i.find((d) => /idx_tasks_open/.test(d));
  L.push({ ok: !!qi, text: `Next-calls list, as the live database plans it: "${qi || q.join('; ')}". It reads only this rep's live leads.` });
  L.push({ ok: !!ii, text: `Shared inbox: "${ii || i.join('; ')}". It reads only open work, never the history.` });
  return report(L);
}

export const LABS = { duplicates, lost: lostLeads, missed: missedCalls, integrations, slow: slowScreens };

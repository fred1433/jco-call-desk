// The call desk: everything that decides. No network, no clock of its own, no randomness except sids.
// Runs inside the Durable Object (src/worker.js) and inside the Node tests against the same schema.
import { SCHEMA, TABLES } from './schema.js';
import { toE164, addressKey, fmtPhone, sameName } from './norm.js';

// Two fictional lines. The source of a call is read from the number it reached (`To`).
export const LINES = { '+15865550100': 'Main line', '+15865550101': 'Google Ads line' };
export const REPS = ['dana', 'luis'];
export const REP_NAMES = { dana: 'Dana', luis: 'Luis' };
// 8:00 AM in Detroit on a fictional Tuesday. All demo times are simulated, counted from here.
export const BASE = Date.UTC(2026, 11, 1, 13, 0);

// Call progress. Terminal states absorb: nothing moves a call back out of them.
const CALL_RANK = { queued: 0, initiated: 1, ringing: 2, 'in-progress': 3, completed: 4, busy: 4, 'no-answer': 4, failed: 4, canceled: 4 };
// SMS status has no sequence number, so the status itself is ranked (Twilio: callbacks may arrive out of order).
export const SMS_RANK = { accepted: 0, scheduled: 0, queued: 1, sending: 2, sent: 3, delivered: 5, undelivered: 5, failed: 5, canceled: 5, received: 5, read: 6 };
const NOBODY_ANSWERED = new Set(['no-answer', 'busy', 'failed', 'canceled']);

// Next calls for one rep. Open work is a few dozen rows (partial index), so it is grouped once, then joined to the
// rep's live leads. Work another rep has claimed moves to that rep's list; the lead's own rep sees who has it, last.
// (min() picking the row's other columns is SQLite's rule; on Postgres those two CTEs become DISTINCT ON.)
export const QUEUE_SQL = `WITH me AS (SELECT ? AS rep, ? AS now),
work AS (
  SELECT t.lead_id, MIN(t.opened_at) AS open_since, t.kind AS open_kind, MAX(t.owner = me.rep) AS mine
  FROM tasks t, me WHERE t.state = 'open' AND t.lead_id IS NOT NULL AND (t.owner IS NULL OR t.owner = me.rep) GROUP BY t.lead_id),
held AS (
  SELECT t.lead_id, MIN(t.opened_at) AS held_since, t.kind AS held_kind, t.owner AS holder
  FROM tasks t, me WHERE t.state = 'open' AND t.lead_id IS NOT NULL AND t.owner <> me.rep GROUP BY t.lead_id),
rows AS (
  SELECT l.id, l.source, l.last_source, l.attempts, l.callback_due, l.created_at, l.last_touch, l.assigned_rep,
    h.street, h.city, w.open_since, w.open_kind, hd.holder, hd.held_kind, hd.held_since, me.now
  FROM me JOIN leads l ON l.assigned_rep = me.rep AND l.status = 'active' JOIN houses h ON h.id = l.house_id
    LEFT JOIN work w ON w.lead_id = l.id LEFT JOIN held hd ON hd.lead_id = l.id
  UNION ALL
  SELECT l.id, l.source, l.last_source, l.attempts, l.callback_due, l.created_at, l.last_touch, l.assigned_rep,
    h.street, h.city, w.open_since, w.open_kind, NULL, NULL, NULL, me.now
  FROM me JOIN work w ON w.mine = 1 JOIN leads l ON l.id = w.lead_id AND l.assigned_rep <> me.rep AND l.status = 'active'
    JOIN houses h ON h.id = l.house_id),
ranked AS (
  SELECT *, CASE WHEN callback_due IS NOT NULL AND callback_due <= now THEN 0 WHEN open_since IS NOT NULL THEN 1
    WHEN holder IS NOT NULL THEN 4 WHEN attempts = 0 THEN 2 ELSE 3 END AS tier FROM rows)
SELECT * FROM ranked
ORDER BY tier,
  CASE tier WHEN 0 THEN callback_due WHEN 1 THEN open_since WHEN 2 THEN -created_at WHEN 3 THEN attempts ELSE held_since END,
  CASE WHEN tier = 3 THEN last_touch ELSE 0 END
LIMIT ?`;

export const INBOX_SQL = `SELECT t.id, t.kind, t.ref_sid, t.lead_id, t.owner, t.version, t.opened_at, t.claimed_at, t.detail,
  t.voicemail_sid, t.voicemail_secs, t.reply_sid, t.note
FROM tasks t WHERE t.state = 'open' ORDER BY t.opened_at LIMIT ?`;

const esc = (s) => String(s).replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
// Clock time in Detroit, daylight saving included.
const DETROIT = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Detroit', hour: 'numeric', minute: '2-digit', hour12: true });
export const hm = (t) => { const p = Object.fromEntries(DETROIT.formatToParts(new Date(t)).map((x) => [x.type, x.value])); return `${p.hour}:${p.minute}`; };
const tries = (n) => (n === 1 ? '1 attempt' : `${n} attempts`);
const short = (sid) => (sid ? sid.slice(0, 2) + '…' + sid.slice(-4) : '');

export const VOICEMAIL_TWIML = '<Response><Say>Sorry we missed you. Please leave your name and the address of the house.</Say>'
  + '<Record maxLength="120" action="record-action" recordingStatusCallback="recording"/></Response>';
export const dialTwiml = (rep) => '<Response><Dial action="dial-action" timeout="30">'
  + `<Client statusCallbackEvent="initiated ringing answered completed" statusCallback="call-status">${esc(rep)}</Client></Dial></Response>`;

export class Desk {
  constructor(db) { this.db = db; }

  init() {
    for (const s of SCHEMA) this.db.run(s);
    if (!this.meta('epoch')) this.setMeta('epoch', Math.random().toString(36).slice(2, 10));
    if (!this.meta('clock')) this.setMeta('clock', BASE);
  }
  wipe() { for (const t of TABLES) this.db.run(`DROP TABLE IF EXISTS ${t}`); this.init(); }

  meta(k) { return this.db.one('SELECT v FROM meta WHERE k = ?', k)?.v ?? null; }
  setMeta(k, v) { this.db.run('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v', k, v == null ? null : String(v)); }
  now() { return Number(this.meta('clock') || BASE); }
  setClock(t) { this.setMeta('clock', t); this.emit('clock', { at: t }); }

  emit(kind, data) { this.db.run('INSERT INTO events (at, kind, data) VALUES (?, ?, ?)', this.now(), kind, JSON.stringify(data)); }
  lastSeq() { return this.db.one('SELECT MAX(seq) AS s FROM events')?.s ?? 0; }
  eventsSince(seq) { return this.db.all('SELECT seq, at, kind, data FROM events WHERE seq > ? ORDER BY seq', seq).map((e) => ({ ...e, data: JSON.parse(e.data) })); }
  log(hook, summary, sig, verdict, tone) { this.db.run('INSERT INTO wire (at, hook, summary, sig, verdict, tone) VALUES (?, ?, ?, ?, ?, ?)', this.now(), hook, summary, sig, verdict, tone); }
  focus(leadId) { if (leadId) this.setMeta('focus', leadId); }

  // ---------- who is this? ----------
  contactsByPhone(e164) {
    return this.db.all('SELECT c.id, c.name FROM phones p JOIN contacts c ON c.id = p.contact_id WHERE p.e164 = ? ORDER BY c.id', e164);
  }
  leadsOfContact(cid) {
    return this.db.all('SELECT l.* FROM contact_houses ch JOIN leads l ON l.house_id = ch.house_id WHERE ch.contact_id = ? ORDER BY l.last_touch DESC', cid);
  }
  pickRep() {
    const rows = this.db.all("SELECT assigned_rep AS rep, COUNT(*) AS n FROM leads WHERE status = 'active' GROUP BY assigned_rep");
    const count = Object.fromEntries(rows.map((r) => [r.rep, r.n]));
    return [...REPS].sort((a, b) => (count[a] || 0) - (count[b] || 0))[0];
  }
  newContact(name, e164, typed) {
    const c = this.db.one('INSERT INTO contacts (name, created_at) VALUES (?, ?) RETURNING id', name, this.now());
    if (e164) this.db.run('INSERT OR IGNORE INTO phones (e164, contact_id, typed_as) VALUES (?, ?, ?)', e164, c.id, typed);
    return c.id;
  }
  newLead(houseId, source, needsCheck = null) {
    const now = this.now();
    return this.db.one(`INSERT INTO leads (house_id, source, last_source, assigned_rep, created_at, last_touch, needs_check)
      VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`, houseId, source, source, this.pickRep(), now, now, needsCheck).id;
  }
  // A caller or texter we know nothing about still gets a record: a house "address not given yet" and a lead.
  leadForUnknown(e164, raw, line, label) {
    const cid = this.newContact(label, e164, raw);
    const h = this.db.one("INSERT INTO houses (street) VALUES ('Address not given yet') RETURNING id");
    this.db.run('INSERT INTO contact_houses (contact_id, house_id) VALUES (?, ?)', cid, h.id);
    return { contactId: cid, leadId: this.newLead(h.id, line, e164 ? null : `Number not readable: ${raw}`) };
  }
  // Number -> one lead, a new lead, or an honest "several possible matches".
  // One house for this number: that lead. Several houses (a shared landline, or one seller with two houses): nobody
  // is picked, the inbox lists them and a person files it.
  identify(raw, line, label) {
    const e164 = toE164(raw);
    const cs = e164 ? this.contactsByPhone(e164) : [];
    const options = cs.flatMap((c) => this.db.all(`SELECT l.id AS leadId, h.street FROM contact_houses ch JOIN leads l ON l.house_id = ch.house_id
      JOIN houses h ON h.id = l.house_id WHERE ch.contact_id = ? ORDER BY l.id`, c.id).map((o) => ({ ...o, id: c.id, name: c.name })));
    const leadIds = [...new Set(options.map((o) => o.leadId))];
    if (leadIds.length === 1) return { leadId: leadIds[0], contactId: cs.length === 1 ? cs[0].id : null, matched: cs.length === 1 ? 'one' : 'one house', e164 };
    if (leadIds.length > 1) return { leadId: null, contactId: null, matched: 'ambiguous', e164, candidates: options };
    return { ...this.leadForUnknown(e164, raw, line, label), matched: 'new', e164 };
  }
  // Who on this house uses this number (for the inbox line), else the first person on the house.
  nameFor(e164, leadId) {
    if (!leadId) return null;
    const r = (e164 && this.db.one(`SELECT c.name FROM phones p JOIN contacts c ON c.id = p.contact_id JOIN contact_houses ch ON ch.contact_id = c.id
      JOIN leads l ON l.house_id = ch.house_id WHERE p.e164 = ? AND l.id = ? ORDER BY c.id LIMIT 1`, e164, leadId))
      || this.db.one(`SELECT c.name FROM contact_houses ch JOIN contacts c ON c.id = ch.contact_id JOIN leads l ON l.house_id = ch.house_id
      WHERE l.id = ? ORDER BY c.id LIMIT 1`, leadId);
    return r?.name || null;
  }

  // ---------- the website form ----------
  ingestForm({ name, phone, street, city, county, situation }) {
    const e164 = toE164(phone);
    const key = addressKey(street, city);
    let contactId = null; let how = 'new seller';
    if (e164) {
      const cs = this.contactsByPhone(e164);
      const placeholder = (n) => /^(Unknown caller|Unknown texter|Name not given)$/.test(n);
      if (cs.length === 1 && (!name || sameName(cs[0].name, name) || placeholder(cs[0].name))) {
        contactId = cs[0].id; how = 'same number as a seller already on file';
        if (name && placeholder(cs[0].name)) this.db.run('UPDATE contacts SET name = ? WHERE id = ?', name, contactId);
      } else if (cs.length === 1) how = 'number already used by someone with another name: kept as a separate person';
      else if (cs.length > 1) { const same = cs.find((c) => sameName(c.name, name)); if (same) { contactId = same.id; how = 'same number and name'; } }
    }
    if (!contactId) contactId = this.newContact(name || 'Name not given', e164, phone);
    else if (e164) this.db.run('INSERT OR IGNORE INTO phones (e164, contact_id, typed_as) VALUES (?, ?, ?)', e164, contactId, phone);

    let house = key ? this.db.one('SELECT * FROM houses WHERE addr_key = ?', key) : null;
    let houseHow = house ? 'same house, address typed differently' : 'new house';
    // A seller who called or texted before the form already has a house waiting for its address: the form completes
    // that house, or, if the address is already on file, files the earlier call on it. Never a second lead.
    const waiting = key ? this.db.one(`SELECT h.id AS house_id, l.id AS lead_id FROM contact_houses ch JOIN houses h ON h.id = ch.house_id
      JOIN leads l ON l.house_id = h.id WHERE ch.contact_id = ? AND h.addr_key IS NULL ORDER BY l.last_touch DESC LIMIT 1`, contactId) : null;
    if (waiting && !house) {
      house = this.db.one('UPDATE houses SET addr_key = ?, street = ?, city = ?, county = ?, situation = ? WHERE id = ? RETURNING *',
        key, street, city || null, county || null, situation || null, waiting.house_id);
      houseHow = 'address added to the lead the first call or text opened';
    } else if (waiting && house) {
      this.fold(waiting, house.id);
      houseHow = 'earlier call or text filed on the house already on file';
    }
    if (!house && !key) {
      const ex = this.leadsOfContact(contactId)[0];
      if (ex) { house = this.db.one('SELECT * FROM houses WHERE id = ?', ex.house_id); houseHow = 'no address given, kept on the seller\'s house'; }
    }
    if (!house) {
      house = this.db.one('INSERT INTO houses (addr_key, street, city, county, situation) VALUES (?, ?, ?, ?, ?) RETURNING *',
        key, key ? street : 'Address not given yet', city || null, county || null, situation || null);
    }
    this.db.run('INSERT OR IGNORE INTO contact_houses (contact_id, house_id) VALUES (?, ?)', contactId, house.id);
    const check = e164 ? null : `Number not readable: ${phone || '(empty)'}`;
    let lead = this.db.one('SELECT * FROM leads WHERE house_id = ?', house.id);
    if (!lead) lead = { id: this.newLead(house.id, 'Website form', check) };
    else this.db.run('UPDATE leads SET last_touch = ?, needs_check = COALESCE(?, needs_check) WHERE id = ?', this.now(), check, lead.id);
    const people = this.db.one('SELECT COUNT(*) AS n FROM contact_houses WHERE house_id = ?', house.id).n;
    this.emit('form', { leadId: lead.id, contactId, how, houseHow, people, typed: phone, e164 });
    this.focus(lead.id);
    this.log('form', `Website form: ${name || 'no name'}, phone typed "${phone || ''}"`, 'n/a',
      `${e164 ? 'Stored as ' + e164 : 'Number unreadable, lead kept and flagged'}; ${how}; ${houseHow}`, 'ok');
    return { leadId: lead.id, contactId, houseId: house.id, how, houseHow, people, e164 };
  }

  // Moves everything of a lead still waiting for its address onto the lead of the house it turned out to be.
  fold(waiting, houseId) {
    const target = this.db.one('SELECT id FROM leads WHERE house_id = ?', houseId).id;
    for (const t of ['calls', 'messages', 'tasks']) this.db.run(`UPDATE ${t} SET lead_id = ? WHERE lead_id = ?`, target, waiting.lead_id);
    this.db.run('UPDATE leads SET last_touch = MAX(last_touch, (SELECT last_touch FROM leads WHERE id = ?)) WHERE id = ?', waiting.lead_id, target);
    this.db.run('INSERT OR IGNORE INTO contact_houses (contact_id, house_id) SELECT contact_id, ? FROM contact_houses WHERE house_id = ?', houseId, waiting.house_id);
    this.db.run('DELETE FROM contact_houses WHERE house_id = ?', waiting.house_id);
    this.db.run('DELETE FROM leads WHERE id = ?', waiting.lead_id);
    this.db.run('DELETE FROM houses WHERE id = ?', waiting.house_id);
    if (Number(this.meta('focus')) === waiting.lead_id) this.setMeta('focus', target);
    this.emit('lead.merged', { from: waiting.lead_id, leadId: target });
  }

  // ---------- Twilio webhooks ----------
  // One entry point. `sigOk` comes from src/signature.js, computed on the public URL.
  webhook(hook, p, { sigOk, online = new Set(REPS) }) {
    const sum = summarize(hook, p);
    if (!sigOk) { this.log(hook, sum, 'rejected', 'Signature missing or wrong: nothing written', 'bad'); return { status: 403, twiml: '', verdict: 'rejected' }; }
    const key = dedupeKey(hook, p);
    const seen = this.db.one('SELECT response FROM webhook_keys WHERE k = ?', key);
    if (seen) { this.log(hook, sum, 'valid', 'Same webhook again: ignored, same reply sent', 'muted'); return { status: 200, twiml: seen.response, verdict: 'duplicate' }; }
    const fn = { voice: this.voice, 'dial-action': this.dialAction, 'call-status': this.callStatus, 'record-action': this.recordAction,
      recording: this.recording, 'sms-in': this.smsIn, 'sms-status': this.smsStatus }[hook];
    if (!fn) return { status: 404, twiml: '', verdict: 'unknown hook' };
    const r = fn.call(this, p, online);
    this.db.run('INSERT INTO webhook_keys (k, response, at) VALUES (?, ?, ?)', key, r.twiml, this.now());
    this.log(hook, sum, 'valid', r.verdict, r.tone || 'ok');
    return { status: 200, ...r };
  }

  voice(p, online) {
    const line = LINES[p.To] || 'Unknown line';
    const id = this.identify(p.From, line, 'Unknown caller');
    this.db.run(`INSERT INTO calls (call_sid, lead_id, from_e164, to_e164, line, direction, status, created_at)
      VALUES (?, ?, ?, ?, ?, 'inbound', ?, ?)`, p.CallSid, id.leadId, id.e164 || p.From, p.To, line, p.CallStatus || 'ringing', this.now());
    if (!id.leadId) {
      this.openTask('match', p.CallSid, null, { candidates: id.candidates, from: id.e164, line, why: 'Number on file for several houses' });
      return { twiml: VOICEMAIL_TWIML, verdict: `${id.candidates.length} possible matches: nobody merged, sent to voicemail`, tone: 'warn' };
    }
    this.db.run('UPDATE leads SET last_source = ?, last_touch = ? WHERE id = ?', line, this.now(), id.leadId);
    const rep = this.db.one('SELECT assigned_rep FROM leads WHERE id = ?', id.leadId).assigned_rep;
    this.focus(id.leadId);
    this.emit('call.incoming', { callSid: p.CallSid, leadId: id.leadId, line, matched: id.matched, rep });
    if (!online.has(rep)) {
      this.openTask('missed_call', p.CallSid, id.leadId, { line, from: id.e164 || p.From, why: `${REP_NAMES[rep]} was offline` });
      return { twiml: VOICEMAIL_TWIML, verdict: `${REP_NAMES[rep]} offline: straight to voicemail, missed call opened`, tone: 'bad' };
    }
    return { twiml: dialTwiml(rep), verdict: `Screen pop on ${REP_NAMES[rep]}'s desk (${id.matched === 'new' ? 'new caller' : 'known seller'}, ${line}); ringing ${REP_NAMES[rep]}` };
  }

  // A missed call is born from whichever says first that nobody was bridged: the <Dial> action, or the rep's own
  // phone (the <Client> status callback) ending unanswered, which still arrives when the seller hangs up first.
  dialAction(p) {
    const call = this.db.one('SELECT * FROM calls WHERE call_sid = ?', p.CallSid);
    if (!call) return { twiml: VOICEMAIL_TWIML, verdict: 'Unknown call, sent to voicemail', tone: 'warn' };
    this.db.run('UPDATE calls SET dial_call_sid = COALESCE(dial_call_sid, ?), dial_status = ?, bridged = ? WHERE call_sid = ?',
      p.DialCallSid || null, p.DialCallStatus, p.DialBridged == null ? null : p.DialBridged === 'true', p.CallSid);
    const missed = p.DialBridged === 'false' || NOBODY_ANSWERED.has(p.DialCallStatus);
    if (!missed) return { twiml: '<Response/>', verdict: 'Answered by the rep' };
    const opened = this.openTask('missed_call', p.CallSid, call.lead_id, { line: call.line, from: call.from_e164, why: `Rep did not answer (${p.DialCallStatus})` });
    return { twiml: VOICEMAIL_TWIML, verdict: opened ? 'Nobody answered: missed call opened on every desk' : 'Missed call already open', tone: 'bad' };
  }

  // Progress of either leg. SequenceNumber when Twilio sends it; terminal states never move back.
  callStatus(p) {
    let call = this.db.one('SELECT * FROM calls WHERE call_sid = ?', p.CallSid);
    let leg = 'parent';
    if (!call) {
      call = this.db.one('SELECT * FROM calls WHERE dial_call_sid = ?', p.CallSid)
        || (p.ParentCallSid ? this.db.one('SELECT * FROM calls WHERE call_sid = ?', p.ParentCallSid) : null);
      leg = 'rep';
      if (!call) return { twiml: '', verdict: 'Unknown call', tone: 'warn' };
      if (!call.dial_call_sid) this.db.run('UPDATE calls SET dial_call_sid = ? WHERE call_sid = ?', p.CallSid, call.call_sid);
    }
    const cur = leg === 'parent' ? call.status : call.leg_status;
    const curSeq = leg === 'parent' ? call.status_seq : call.leg_seq;
    const seq = p.SequenceNumber == null ? null : Number(p.SequenceNumber);
    const terminal = (s) => (CALL_RANK[s] ?? -1) >= 4;
    let apply = seq == null ? !cur || (CALL_RANK[p.CallStatus] ?? -1) > (CALL_RANK[cur] ?? -1) : seq > curSeq;
    if (cur && terminal(cur) && !terminal(p.CallStatus)) apply = false;
    const who = leg === 'parent' ? "Seller's call" : "Rep's phone";
    if (!apply) return { twiml: '', verdict: `${who}: "${p.CallStatus}" is older than "${cur}", ignored`, tone: 'muted' };
    if (leg === 'parent') this.db.run('UPDATE calls SET status = ?, status_seq = ? WHERE call_sid = ?', p.CallStatus, seq ?? curSeq, call.call_sid);
    else this.db.run('UPDATE calls SET leg_status = ?, leg_seq = ? WHERE call_sid = ?', p.CallStatus, seq ?? curSeq, call.call_sid);
    this.emit('call.status', { callSid: call.call_sid, leg, status: p.CallStatus, leadId: call.lead_id });
    if (leg === 'rep' && NOBODY_ANSWERED.has(p.CallStatus) && call.lead_id && call.bridged !== 1) {
      const opened = this.openTask('missed_call', call.call_sid, call.lead_id, { line: call.line, from: call.from_e164, why: `Rep did not answer (${p.CallStatus})` });
      return { twiml: '', verdict: `${who} now "${p.CallStatus}": ${opened ? 'nobody answered, missed call opened on every desk' : 'missed call already open'}`, tone: opened ? 'bad' : 'muted' };
    }
    return { twiml: '', verdict: `${who} now "${p.CallStatus}"${leg === 'parent' && terminal(p.CallStatus) ? ': the missed call stays open' : ''}` };
  }

  attachVoicemail(callSid, recSid, secs) {
    const r = this.db.all(`UPDATE tasks SET voicemail_sid = ?, voicemail_secs = ? WHERE kind = 'missed_call' AND ref_sid = ? AND voicemail_sid IS NULL RETURNING id, lead_id`,
      recSid, Number(secs) || 0, callSid);
    if (r[0]) this.emit('voicemail', { taskId: r[0].id, leadId: r[0].lead_id, secs: Number(secs) || 0 });
    return r.length > 0;
  }
  recordAction(p) {
    const recSid = String(p.RecordingUrl || '').split('/').pop() || null;
    const added = recSid && this.attachVoicemail(p.CallSid, recSid, p.RecordingDuration);
    const verdict = !recSid ? 'No voicemail left: the missed call stays open'
      : added ? `Voicemail (${p.RecordingDuration} s) attached to the missed call, which stays open` : 'Voicemail already attached';
    return { twiml: '<Response><Hangup/></Response>', verdict, tone: added ? 'ok' : 'muted' };
  }
  recording(p) {
    if (p.RecordingStatus !== 'completed') return { twiml: '', verdict: `Recording ${p.RecordingStatus}` };
    const added = this.attachVoicemail(p.CallSid, p.RecordingSid, p.RecordingDuration);
    return { twiml: '', verdict: added ? 'Voicemail attached once' : 'Voicemail already attached: not added twice', tone: added ? 'ok' : 'muted' };
  }

  smsIn(p) {
    const line = LINES[p.To] || 'Unknown line';
    const id = this.identify(p.From, line, 'Unknown texter');
    this.db.run(`INSERT INTO messages (message_sid, lead_id, direction, from_e164, to_e164, body, status, status_rank, created_at)
      VALUES (?, ?, 'inbound', ?, ?, ?, 'received', 5, ?)`, p.MessageSid, id.leadId, id.e164 || p.From, p.To, p.Body || '', this.now());
    if (!id.leadId) {
      this.openTask('match', p.MessageSid, null, { candidates: id.candidates, from: id.e164, line, why: 'Number on file for several houses', body: p.Body });
      return { twiml: '<Response/>', verdict: `${id.candidates.length} possible matches: text kept, nobody merged`, tone: 'warn' };
    }
    this.db.run('UPDATE leads SET last_source = ?, last_touch = ? WHERE id = ?', line, this.now(), id.leadId);
    // One thread per sender on a house (two heirs text separately). A new text on a thread already waiting bumps its
    // version, so a rep closing an older view of it is refused, and reopens the reply: the new text has none yet.
    const from = id.e164 || p.From;
    const t = this.db.one("SELECT id FROM tasks WHERE kind = 'sms' AND lead_id = ? AND state = 'open' AND json_extract(detail, '$.from') = ?", id.leadId, from);
    if (t) {
      this.db.run('UPDATE tasks SET version = version + 1, reply_sid = NULL, detail = ? WHERE id = ?', JSON.stringify({ body: p.Body, line, from }), t.id);
      this.emit('task.updated', { taskId: t.id, leadId: id.leadId });
    } else this.openTask('sms', p.MessageSid, id.leadId, { body: p.Body, line, from });
    this.focus(id.leadId);
    return { twiml: '<Response/>', verdict: 'Text to answer, on every desk', tone: 'bad' };
  }

  smsStatus(p) {
    const m = this.db.one('SELECT * FROM messages WHERE message_sid = ?', p.MessageSid);
    if (!m) return { twiml: '', verdict: 'Unknown message', tone: 'warn' };
    const rank = SMS_RANK[p.MessageStatus] ?? -1;
    if (rank <= m.status_rank) return { twiml: '', verdict: `"${p.MessageStatus}" arrived after "${m.status}": ignored`, tone: 'muted' };
    this.db.run('UPDATE messages SET status = ?, status_rank = ?, error_code = ? WHERE message_sid = ?', p.MessageStatus, rank, p.ErrorCode || null, p.MessageSid);
    this.emit('sms.status', { messageSid: p.MessageSid, status: p.MessageStatus, leadId: m.lead_id });
    if (p.MessageStatus === 'undelivered' || p.MessageStatus === 'failed') {
      this.openTask('sms_failed', p.MessageSid, m.lead_id, { errorCode: p.ErrorCode || null, body: m.body });
      return { twiml: '', verdict: `Text not delivered${p.ErrorCode ? ` (error ${p.ErrorCode})` : ''}: flagged red on every desk`, tone: 'bad' };
    }
    return { twiml: '', verdict: `Text now "${p.MessageStatus}"${p.MessageStatus === 'delivered' ? ': the task stays open until a rep closes it' : ''}` };
  }

  openTask(kind, ref, leadId, detail) {
    const r = this.db.all(`INSERT OR IGNORE INTO tasks (kind, ref_sid, lead_id, opened_at, detail) VALUES (?, ?, ?, ?, ?) RETURNING id`,
      kind, ref, leadId, this.now(), JSON.stringify(detail || {}));
    if (r[0]) this.emit('task.opened', { taskId: r[0].id, kind, leadId });
    return r.length > 0;
  }

  // ---------- what a rep does ----------
  task(id) { return this.db.one('SELECT * FROM tasks WHERE id = ?', id); }

  // Atomic: one conditional write. Two reps pressing at once get one winner; the other learns who.
  claim(taskId, rep) {
    const won = this.db.all("UPDATE tasks SET owner = ?, claimed_at = ? WHERE id = ? AND state = 'open' AND owner IS NULL RETURNING id, lead_id, kind", rep, this.now(), taskId);
    if (won[0]) { this.emit('task.claimed', { taskId, rep, leadId: won[0].lead_id, kind: won[0].kind }); return { ok: true }; }
    const t = this.task(taskId);
    if (!t) return { ok: false, msg: 'No such task' };
    if (t.state !== 'open') return { ok: false, msg: `Already handled by ${REP_NAMES[t.handled_by] || t.handled_by}` };
    return { ok: t.owner === rep, takenBy: t.owner, msg: t.owner === rep ? 'Already yours' : `Taken by ${REP_NAMES[t.owner] || t.owner}` };
  }

  reply(taskId, rep, body, sid) {
    const c = this.claim(taskId, rep);
    if (!c.ok) return c;
    const t = this.task(taskId);
    if (t.reply_sid) return { ok: false, msg: 'Already replied' };
    const from = JSON.parse(t.detail || '{}').from ?? null;
    const inbound = this.db.one(`SELECT from_e164, to_e164 FROM messages WHERE lead_id = ? AND direction = 'inbound' AND (? IS NULL OR from_e164 = ?)
      ORDER BY created_at DESC, rowid DESC LIMIT 1`, t.lead_id, from, from);
    if (!inbound) return { ok: false, msg: 'Nothing to reply to' };
    this.db.run(`INSERT INTO messages (message_sid, lead_id, direction, from_e164, to_e164, body, status, status_rank, created_at)
      VALUES (?, ?, 'outbound', ?, ?, ?, 'queued', 1, ?)`, sid, t.lead_id, inbound.to_e164, inbound.from_e164, body, this.now());
    this.db.run('UPDATE tasks SET reply_sid = ? WHERE id = ?', sid, taskId);
    this.emit('sms.sent', { taskId, messageSid: sid, rep, leadId: t.lead_id });
    return { ok: true, messageSid: sid };
  }

  // A rep texting first (used by the scene for the landlord follow-up).
  sendText(leadId, rep, toE, fromLine, body, sid) {
    this.db.run(`INSERT INTO messages (message_sid, lead_id, direction, from_e164, to_e164, body, status, status_rank, created_at)
      VALUES (?, ?, 'outbound', ?, ?, ?, 'queued', 1, ?)`, sid, leadId, fromLine, toE, body, this.now());
    this.emit('sms.sent', { messageSid: sid, rep, leadId });
    this.log('api', `${REP_NAMES[rep]} texts ${fmtPhone(toE)} from the ${LINES[fromLine]}`, 'n/a', 'Message queued', 'ok');
  }

  callback(taskId, rep) {
    const t = this.task(taskId);
    if (!t || t.state !== 'open' || t.owner !== rep) return { ok: false, msg: t && t.owner && t.owner !== rep ? `Taken by ${REP_NAMES[t.owner]}` : 'Claim it first' };
    if (t.lead_id) this.db.run('UPDATE leads SET attempts = attempts + 1, last_touch = ? WHERE id = ?', this.now(), t.lead_id);
    this.db.run('UPDATE tasks SET note = ? WHERE id = ?', `Callback logged by ${REP_NAMES[rep]} at ${hm(this.now())}`, taskId);
    this.emit('task.note', { taskId, rep, leadId: t.lead_id });
    return { ok: true };
  }

  reassign(taskId, rep, to) {
    if (!REPS.includes(to)) return { ok: false, msg: 'Unknown rep' };
    const r = this.db.all("UPDATE tasks SET owner = ? WHERE id = ? AND owner = ? AND state = 'open' RETURNING lead_id", to, taskId, rep);
    if (!r[0]) return { ok: false, msg: 'Only the rep who has it can hand it over' };
    this.emit('task.claimed', { taskId, rep: to, leadId: r[0].lead_id, handedBy: rep });
    return { ok: true };
  }

  // A caller to match closes only by being filed on one of the houses it could be.
  link(taskId, rep, leadId) {
    const t = this.task(taskId);
    if (!t || t.kind !== 'match' || t.state !== 'open') return { ok: false, msg: 'Nothing to match' };
    if (t.owner !== rep) return { ok: false, msg: t.owner ? `Taken by ${REP_NAMES[t.owner]}` : 'Claim it first' };
    const d = JSON.parse(t.detail || '{}');
    if (!(d.candidates || []).some((c) => c.leadId === leadId)) return { ok: false, msg: 'Not one of the possible houses' };
    for (const tb of ['calls', 'messages']) this.db.run(`UPDATE ${tb} SET lead_id = ? WHERE ${tb === 'calls' ? 'call_sid' : 'message_sid'} = ? AND lead_id IS NULL`, leadId, t.ref_sid);
    this.db.run('UPDATE leads SET last_touch = ? WHERE id = ?', this.now(), leadId);
    const street = this.db.one('SELECT h.street FROM leads l JOIN houses h ON h.id = l.house_id WHERE l.id = ?', leadId)?.street;
    this.db.run("UPDATE tasks SET state = 'handled', handled_by = ?, handled_at = ?, lead_id = ?, note = ? WHERE id = ?",
      rep, this.now(), leadId, `Filed on ${street} by ${REP_NAMES[rep]}`, taskId);
    this.emit('task.handled', { taskId, rep, leadId });
    this.focus(leadId);
    return { ok: true };
  }

  // Closes only what the rep actually saw: if a new text arrived since (version moved), the close is refused.
  handle(taskId, rep, version) {
    const m = this.task(taskId);
    if (m && m.kind === 'match' && m.state === 'open') return { ok: false, msg: 'Pick the house first: it stays in the inbox until it is filed.' };
    const r = this.db.all(`UPDATE tasks SET state = 'handled', handled_by = ?, handled_at = ? WHERE id = ? AND state = 'open' AND owner = ? AND version = ? RETURNING lead_id`,
      rep, this.now(), taskId, rep, version);
    if (r[0]) { this.emit('task.handled', { taskId, rep, leadId: r[0].lead_id }); return { ok: true }; }
    const t = this.task(taskId);
    if (!t) return { ok: false, msg: 'No such task' };
    if (t.state !== 'open') return { ok: false, msg: 'Already handled' };
    if (t.owner !== rep) return { ok: false, msg: t.owner ? `Taken by ${REP_NAMES[t.owner]}` : 'Claim it first' };
    return { ok: false, stale: true, msg: 'A new message arrived since you opened this. It stays open.' };
  }

  // ---------- the two screens ----------
  queue(rep, limit = 8) {
    const now = this.now();
    return this.db.all(QUEUE_SQL, rep, now, limit).map((r) => ({ leadId: r.id, street: r.street, city: r.city, reason: reason(r, now, rep), tier: r.tier }));
  }
  inbox(limit = 50) { return this.db.all(INBOX_SQL, limit); }

  leadCard(id) {
    const l = this.db.one('SELECT l.*, h.street, h.city, h.county, h.situation FROM leads l JOIN houses h ON h.id = l.house_id WHERE l.id = ?', id);
    if (!l) return null;
    const people = this.db.all(`SELECT c.id, c.name, p.e164, p.typed_as FROM contact_houses ch JOIN contacts c ON c.id = ch.contact_id
      LEFT JOIN phones p ON p.contact_id = c.id WHERE ch.house_id = ? ORDER BY c.id`, l.house_id);
    const calls = this.db.all('SELECT call_sid, line, status, leg_status, dial_status, bridged, created_at FROM calls WHERE lead_id = ? ORDER BY created_at DESC LIMIT 4', id);
    const texts = this.db.all('SELECT message_sid, direction, body, status, error_code, created_at FROM messages WHERE lead_id = ? ORDER BY created_at DESC LIMIT 4', id);
    const tasks = this.db.all('SELECT id, kind, state, owner, opened_at, handled_by, voicemail_secs FROM tasks WHERE lead_id = ? ORDER BY opened_at DESC LIMIT 6', id);
    return { id: l.id, street: l.street, city: l.city, county: l.county, situation: l.situation, source: l.source, lastSource: l.last_source,
      rep: l.assigned_rep, attempts: l.attempts, callbackDue: l.callback_due, createdAt: l.created_at, needsCheck: l.needs_check,
      people: people.map((p) => ({ id: p.id, name: p.name, phone: fmtPhone(p.e164), e164: p.e164, typed: p.typed_as })), calls, texts, tasks };
  }

  snapshot() {
    const now = this.now();
    const rows = this.inbox();
    const inbox = rows.map((t) => {
      const card = t.lead_id ? this.db.one('SELECT h.street, h.city, l.assigned_rep FROM leads l JOIN houses h ON h.id = l.house_id WHERE l.id = ?', t.lead_id) : null;
      const detail = JSON.parse(t.detail || '{}');
      const who = { name: this.nameFor(detail.from, t.lead_id) };
      const reply = t.reply_sid ? this.db.one('SELECT status, error_code FROM messages WHERE message_sid = ?', t.reply_sid) : null;
      return { id: t.id, kind: t.kind, leadId: t.lead_id, owner: t.owner, version: t.version, openedAt: t.opened_at, detail,
        voicemailSecs: t.voicemail_secs, reply, note: t.note, seller: who?.name || null, street: card?.street || null, city: card?.city || null, rep: card?.assigned_rep || null };
    });
    const queues = Object.fromEntries(REPS.map((r) => [r, this.queue(r)]));
    const ringing = this.db.all(`SELECT c.call_sid, c.lead_id, c.line, l.assigned_rep FROM calls c JOIN leads l ON l.id = c.lead_id
      WHERE c.direction = 'inbound' AND c.dial_status IS NULL AND c.status IN ('ringing', 'in-progress')
      AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.ref_sid = c.call_sid)`).map((c) => ({ callSid: c.call_sid, leadId: c.lead_id, line: c.line, rep: c.assigned_rep }));
    const ids = new Set([...inbox.map((t) => t.leadId), ...REPS.flatMap((r) => queues[r].map((q) => q.leadId)), Number(this.meta('focus')) || null].filter(Boolean));
    const leads = Object.fromEntries([...ids].map((id) => [id, this.leadCard(id)]));
    const wire = this.db.all('SELECT id, at, hook, summary, sig, verdict, tone FROM wire ORDER BY id DESC LIMIT 40');
    return { epoch: this.meta('epoch'), clock: now, beat: Number(this.meta('beat') || 0), waiting: this.meta('waiting'), focus: Number(this.meta('focus')) || null,
      inbox, queues, ringing, leads, wire };
  }

  // Lost-lead invariant: every call, text and form is tied to a lead, or waits in the inbox, still open, for a person to file it.
  orphans() {
    return this.db.one(`SELECT
      (SELECT COUNT(*) FROM calls c WHERE c.lead_id IS NULL AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.ref_sid = c.call_sid AND t.kind = 'match' AND t.state = 'open')) +
      (SELECT COUNT(*) FROM messages m WHERE m.lead_id IS NULL AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.ref_sid = m.message_sid AND t.kind = 'match' AND t.state = 'open')) +
      (SELECT COUNT(*) FROM houses h WHERE NOT EXISTS (SELECT 1 FROM leads l WHERE l.house_id = h.id)) +
      (SELECT COUNT(*) FROM contacts c WHERE NOT EXISTS (SELECT 1 FROM contact_houses ch WHERE ch.contact_id = c.id)) AS n`).n;
  }
}

const KIND_LABEL = { sms: 'Text to answer', sms_failed: 'Text not delivered', match: 'Caller to match', missed_call: 'Missed call' };
export function reason(r, now, rep) {
  const src = r.last_source || r.source;
  const whose = rep && r.assigned_rep !== rep ? `, ${REP_NAMES[r.assigned_rep] || r.assigned_rep}'s lead` : '';
  if (r.callback_due != null && r.callback_due <= now) return `Promised callback ${hm(r.callback_due)}`;
  if (r.open_since != null) return `${KIND_LABEL[r.open_kind] || 'Open'} ${hm(r.open_since)}, ${src}, ${tries(r.attempts)}${whose}`;
  if (r.holder != null) return `${REP_NAMES[r.holder] || r.holder} has the ${(KIND_LABEL[r.held_kind] || 'open item').toLowerCase()} ${hm(r.held_since)}`;
  const later = r.callback_due != null ? `, callback promised for ${hm(r.callback_due)}` : '';
  if (r.attempts === 0) return `New lead, ${src}${later}`;
  return `${src}, ${tries(r.attempts)}${later}`;
}

export function dedupeKey(hook, p) {
  switch (hook) {
    case 'voice': return `voice:${p.CallSid}`;
    case 'dial-action': return `dial:${p.CallSid}:${p.DialCallSid || ''}:${p.DialCallStatus}`;
    case 'call-status': return `status:${p.CallSid}:${p.CallStatus}:${p.SequenceNumber ?? ''}`;
    case 'record-action': return `record:${p.CallSid}:${p.RecordingUrl || ''}`;
    case 'recording': return `recording:${p.RecordingSid}:${p.RecordingStatus}`;
    case 'sms-in': return `sms:${p.MessageSid}`;
    case 'sms-status': return `smsstatus:${p.MessageSid}:${p.MessageStatus}`;
    default: return `${hook}:${JSON.stringify(p)}`;
  }
}

function summarize(hook, p) {
  const pick = { voice: ['CallSid', 'From', 'To', 'CallStatus'], 'dial-action': ['CallSid', 'DialCallStatus', 'DialBridged'],
    'call-status': ['CallSid', 'CallStatus', 'SequenceNumber'], 'record-action': ['CallSid', 'CallStatus', 'RecordingDuration'],
    recording: ['RecordingSid', 'RecordingStatus', 'RecordingDuration'], 'sms-in': ['MessageSid', 'From', 'Body'],
    'sms-status': ['MessageSid', 'MessageStatus', 'ErrorCode'] }[hook] || Object.keys(p).slice(0, 3);
  return pick.filter((k) => p[k] != null).map((k) => `${k}=${/Sid$/.test(k) ? short(p[k]) : k === 'Body' ? `"${String(p[k]).slice(0, 28)}"` : p[k]}`).join('  ');
}

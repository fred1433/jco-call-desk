// Two independent desk clients, each with its own WebSocket to this visit's Durable Object.
// Nothing here decides anything: the page draws what the server confirmed, and sends what a rep pressed.
(() => {
  const BASE = new URL('.', location.href).pathname;
  const qs = new URLSearchParams(location.search);
  let sid = qs.get('s');
  if (!/^[a-z0-9]{8,32}$/.test(sid || '')) {
    const b = new Uint8Array(8); crypto.getRandomValues(b);
    sid = [...b].map((x) => x.toString(36).padStart(2, '0')).join('').slice(0, 14);
    qs.set('s', sid); qs.delete('view');
    history.replaceState(null, '', `${location.pathname}?${qs}`);
  }
  const view = ['dana', 'luis'].includes(qs.get('view')) ? qs.get('view') : null;
  const REPS = view ? [view] : ['dana', 'luis'];
  const NAMES = { dana: 'Dana', luis: 'Luis' };
  const $ = (s, r = document) => r.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // Detroit time, daylight saving included (same rule as src/desk.js).
  const DETROIT = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Detroit', hour: 'numeric', minute: '2-digit', hour12: true });
  const hm = (t) => { if (!t) return ''; const p = Object.fromEntries(DETROIT.formatToParts(new Date(t)).map((x) => [x.type, x.value])); return `${p.hour}:${p.minute}`; };
  const day = (t, now) => { const d = Math.floor((now - t) / 86400e3); return d >= 1 ? (d === 1 ? 'yesterday' : `${d} days ago`) : hm(t); };

  let userFocus = null; let lastServerFocus = null; let mobileRep = view || 'dana';
  const notes = {}; const fresh = new Set(); let pressStamp = null; let replaying = false; let pageNote = null;

  class Client {
    constructor(rep) { this.rep = rep; this.seq = 0; this.epoch = null; this.state = null; this.manual = false; this.status = 'connecting'; this.retry = 0; this.pending = new Map(); this.connect(); }
    connect() {
      const ws = this.ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${BASE}api/s/${sid}/ws?rep=${this.rep}`);
      this.status = this.manual ? 'off' : (this.status === 'live' ? 'reconnecting' : this.status);
      ws.onopen = () => { this.retry = 0; ws.send(JSON.stringify({ t: 'hello', since: this.seq, epoch: this.epoch })); };
      ws.onmessage = (e) => {
        const m = JSON.parse(e.data);
        if (m.t === 'reset') { this.seq = 0; this.epoch = null; userFocus = null; return; }
        if (m.t === 'ack') { const cb = this.pending.get(m.id); this.pending.delete(m.id); if (cb) cb(m); return; }
        if (m.t !== 'update') return;
        if (this.epoch && m.state.epoch !== this.epoch) this.seq = 0;
        const evs = m.events.filter((ev) => ev.seq > this.seq);
        if (this.catchup) { notes[this.rep] = { kind: 'flash', text: `Back online: caught up on ${evs.length} update${evs.length === 1 ? '' : 's'} missed while away.`, until: Date.now() + 6000 }; this.catchup = false; }
        this.seq = Math.max(this.seq, m.seq || 0); this.epoch = m.state.epoch; this.state = m.state; this.status = 'live';
        react(this, evs); render();
      };
      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.status = this.manual ? 'off' : 'reconnecting'; render();
        if (!this.manual) setTimeout(() => { if (!this.manual && this.ws === ws) { this.catchup = true; this.connect(); } }, Math.min(5000, 400 * 2 ** this.retry++));
      };
    }
    drop() { this.manual = true; try { this.ws.close(); } catch {} this.status = 'off'; render(); }
    rejoin() { this.manual = false; this.catchup = true; this.status = 'reconnecting'; this.connect(); render(); }
    send(m) { if (this.ws && this.ws.readyState === 1) { this.ws.send(JSON.stringify(m)); return true; } return false; }
    act(op, taskId, extra = {}) {
      return new Promise((res) => {
        const id = Math.random().toString(36).slice(2);
        this.pending.set(id, res);
        if (!this.send({ t: 'act', id, op, taskId, ...extra })) { this.pending.delete(id); res({ ok: false, msg: `${NAMES[this.rep]} is offline. Reconnect first.` }); return; }
        setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); res({ ok: false, msg: 'No answer from the desk. Try again.' }); } }, 7000);
      });
    }
  }

  const clients = Object.fromEntries(REPS.map((r) => [r, new Client(r)]));
  // The page draws from a desk that is still connected; a desk that was cut keeps an old copy of the state.
  const isLive = (c) => c.ws && c.ws.readyState === 1;
  const primary = () => Object.values(clients).filter((c) => c.state).sort((a, b) => (isLive(b) - isLive(a)) || (b.seq - a.seq))[0];
  const liveClient = () => Object.values(clients).find(isLive) || null;

  // Animations answer only server-confirmed events.
  function react(client, evs) {
    if (client !== primary()) return;
    for (const ev of evs) {
      if (ev.kind === 'task.opened' && ev.data.kind === 'missed_call') pressStamp = 'missed';
      if (ev.kind === 'task.claimed') pressStamp = 'taken';
      if (ev.kind === 'task.opened' || ev.kind === 'task.updated') fresh.add(ev.data.taskId);
      if (ev.kind === 'form' && ev.data.people > 1) fresh.add(`p${ev.data.contactId}`);
    }
  }

  // ---------- drawing ----------
  const STEP = (s) => {
    const b = s.beat || 0; const w = s.waiting;
    const done = []; let now = null;
    if (b >= 1) done.push(0);
    if (b === 2) now = 1;
    if (b >= 3) done.push(1);
    if (w === 'claim') now = 2;
    if ((b >= 3 && w !== 'claim') || b >= 4) done.push(2);
    if (b >= 4) done.push(3);
    if (b === 5) now = 4;
    if (b >= 6) done.push(4);
    if (w === 'reply') now = 5;
    if ((b >= 6 && w !== 'reply') || b >= 7) done.push(5);
    if (b >= 7) done.push(6);
    if (now == null && b >= 1 && b < 7 && !w) now = [0, 1, 2, 3, 4, 5, 6].find((i) => !done.includes(i)) ?? null;
    return { done, now };
  };

  function renderBeats(s) {
    if (s && s.beat > 0) replaying = false;
    const { done, now } = s ? STEP(s) : { done: [], now: null };
    document.querySelectorAll('#beats li').forEach((li) => {
      const i = Number(li.dataset.step);
      li.classList.toggle('done', done.includes(i));
      li.classList.toggle('now', i === now);
      li.classList.toggle('last', now == null && done.length > 0 && i === Math.max(...done));
    });
    const p = $('#prompt');
    const w = s && s.waiting;
    p.textContent = pageNote ? pageNote.text
      : w === 'claim' ? 'Missed call on both desks. Press "I\'ve got it" on the house card, as Dana or as Luis.'
      : w === 'reply' ? 'Denise texted back. Reply from either desk; watch the status come back.'
      : w === 'done' ? 'That was the morning. Try the cases below, or replay it from 8:40.' : '';
    p.classList.toggle('err', !!pageNote);
    $('#clock').textContent = s ? hm(s.clock) : '9:13';
  }

  function stampHtml(lead, s) {
    const missed = lead.tasks.find((t) => t.kind === 'missed_call');
    if (!missed) return '';
    const press = pressStamp;
    let out = '';
    if (missed.state === 'handled') out += `<div class="stamp handled"><b>Handled</b><span>by ${esc(NAMES[missed.handled_by] || '')}</span></div>`;
    else {
      out += `<div class="stamp${press === 'missed' ? ' press' : ''}"><b>Missed</b><span>${hm(missed.opened_at)} AM</span></div>`;
      if (missed.owner) out += `<div class="stamp taken${press === 'taken' ? ' press' : ''}"><b>Taken by ${esc(NAMES[missed.owner])}</b></div>`;
    }
    return out;
  }

  function renderHouse(s) {
    const el = $('#house');
    const id = userFocus || (s && s.focus);
    const lead = s && id ? s.leads[id] : null;
    if (!lead) {
      el.className = 'house empty-card';
      el.innerHTML = s && !s.beat && !replaying && !s.waiting
        ? `<div class="tab">8:40 AM, before the first call</div><p class="flag">Demo property · Macomb County, MI</p>
        <h2 class="addr quiet">The phones are quiet.</h2>
        <p class="hint">At 8:41 a seller in Roseville fills in the form. At 9:12 she calls from her cell, and nobody picks up. Her house opens here, on both desks at once.</p>`
        : `<div class="tab">Opening the desk</div><p class="flag">Demo property · Macomb County, MI</p><h2 class="addr quiet">One moment.</h2>`;
      return;
    }
    el.className = 'house';
    const missed = lead.tasks.find((t) => t.kind === 'missed_call' && t.state === 'open');
    const ring = s.ringing.find((r) => r.leadId === lead.id);
    const log = [];
    for (const c of lead.calls) {
      const miss = c.dial_status && c.dial_status !== 'completed';
      log.push({ t: c.created_at, html: `Call on the ${esc(c.line)}: ${c.dial_status ? (miss ? `<span class="bad">nobody answered (${esc(c.dial_status)})</span>` : 'answered') : 'ringing'}` });
    }
    const vm = lead.tasks.find((t) => t.voicemail_secs);
    if (vm) log.push({ t: vm.opened_at + 50e3, html: `Voicemail, ${vm.voicemail_secs} s <span class="typed">(simulated, no audio)</span>` });
    for (const m of lead.texts) log.push({ t: m.created_at, html: m.direction === 'inbound' ? `Text from seller: “${esc(m.body)}”` : `Reply: “${esc(m.body)}” <span class="chip ${m.status === 'delivered' ? 'ok' : m.error_code ? 'bad' : ''}">${esc(statusWord(m))}</span>` });
    log.sort((a, b) => b.t - a.t);
    const people = lead.people.map((p) => `<li class="${fresh.has(`p${p.id}`) ? 'new' : ''}"><strong>${esc(p.name)}</strong><span class="phone">${esc(p.phone || 'no number')}</span>${p.typed && p.typed !== p.phone ? `<span class="typed">typed as “${esc(p.typed)}”</span>` : ''}</li>`).join('');
    let status = '';
    if (ring) status = `<p class="status ring">Ringing on ${esc(NAMES[ring.rep])}'s desk now, ${esc(ring.line)}</p>`;
    else if (missed && missed.owner) status = `<p class="status taken">${esc(NAMES[missed.owner])} has it. Next step: call ${esc(lead.people[0]?.name.split(' ')[0] || 'the seller')} back.</p>`;
    else if (missed) status = '<p class="status ring">On every desk until someone claims it</p>';
    // The claim sits on the card itself, under the MISSED stamp, where the TAKEN stamp then lands.
    const claim = missed && !missed.owner ? `<div class="claimbox"><p>Who calls ${esc(lead.people[0]?.name.split(' ')[0] || 'the seller')} back?</p>${REPS.map((r) =>
      `<button class="btn btn-red" type="button" data-op="claim" data-task="${missed.id}" data-rep="${r}"><span class="mini">${NAMES[r][0]}</span>I've got it<small>as ${NAMES[r]}</small></button>`).join('')}</div>` : '';
    el.innerHTML = `
      <div class="tab">${esc(NAMES[lead.rep])}'s lead</div>
      <p class="flag">Demo property · ${esc(lead.city || 'city not given')}, MI</p>
      <h2 class="addr">${esc(lead.street)}</h2>
      ${stampHtml(lead, s)}${claim}
      <p class="where">${esc([lead.city, lead.county].filter(Boolean).join(', ') || 'Address not given yet')}</p>
      <div class="tagline">${lead.situation ? `<span class="tag">${esc(lead.situation)}</span>` : ''}${lead.people.length > 1 ? `<span class="tag navy">${lead.people.length} people on this house</span>` : ''}${lead.needsCheck ? `<span class="tag warn">${esc(lead.needsCheck)}</span>` : ''}</div>
      <dl class="facts">
        <div><dt>First came in</dt><dd>${esc(lead.source)}, ${esc(day(lead.createdAt, s.clock))}</dd></div>
        <div><dt>Latest contact</dt><dd>${esc(lead.lastSource || lead.source)}</dd></div>
        <div><dt>Call attempts</dt><dd class="num">${lead.attempts}${lead.callbackDue ? `, callback ${hm(lead.callbackDue)}` : ''}</dd></div>
      </dl>
      <h3>People on this house</h3>
      <ul class="people">${people}</ul>
      ${log.length ? `<h3>Today</h3><ol class="log">${log.slice(0, 5).map((l) => `<li><time>${hm(l.t)}</time><span>${l.html}</span></li>`).join('')}</ol>` : ''}
      ${status}`;
  }

  // Twilio's own steps, named as they are: queued, sending, sent (left Twilio), delivered (the phone confirmed).
  function statusWord(m) {
    if (m.status === 'delivered' || m.status === 'read') return 'Delivered';
    if (m.status === 'undelivered' || m.status === 'failed') return `Not delivered${m.error_code ? `, error ${m.error_code}` : ''}`;
    return { queued: 'Queued', sending: 'Sending', sent: 'Sent', accepted: 'Queued', scheduled: 'Scheduled', canceled: 'Canceled' }[m.status] || m.status;
  }

  const BELL = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.6 10.8a15.5 15.5 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25 11.4 11.4 0 0 0 3.6.57 1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.25.2 2.45.57 3.57a1 1 0 0 1-.25 1z"/></svg>';
  const KIND = { missed_call: 'Missed call', sms: 'Text to answer', sms_failed: 'Text not delivered', match: 'Caller to match' };

  function itemHtml(t, rep, s) {
    const mine = t.owner === rep; const other = t.owner && !mine;
    const d = t.detail || {};
    const focusId = userFocus || s.focus;
    let body = '';
    if (t.kind === 'missed_call') body = `<p class="sub">${esc(d.line || '')}${t.voicemailSecs ? `, voicemail ${t.voicemailSecs} s` : ''}${d.why && /offline/.test(d.why) ? `, ${esc(d.why)}` : ''}</p>`;
    if (t.kind === 'sms') body = `<p class="quote">“${esc(d.body)}”</p>`;
    if (t.kind === 'sms_failed') body = `<p class="quote">“${esc(d.body)}”</p><p class="err">Not delivered${d.errorCode === '30034' ? ': error 30034, the Main line has no approved texting campaign yet, so Twilio blocks it (simulated).' : d.errorCode ? `: error ${esc(d.errorCode)}` : '.'}</p>`;
    const cands = d.candidates || [];
    if (t.kind === 'match') body = `<p class="sub">${esc(d.from || '')} is on file for ${cands.length} houses: ${esc(cands.map((c) => `${c.name}, ${c.street}`).join(' and '))}. Nobody merged.</p>`;
    const acts = [];
    if (!t.owner) acts.push(`<button class="btn btn-red btn-small" data-op="${t.kind === 'sms' ? 'reply' : 'claim'}" data-task="${t.id}">${t.kind === 'sms' ? 'Reply' : "I've got it"}</button>`);
    if (mine && t.kind === 'match') {
      cands.forEach((c) => acts.push(`<button class="btn btn-line btn-small" data-op="link" data-task="${t.id}" data-target="${c.leadId}">File on ${esc(c.street)}</button>`));
    } else if (mine) {
      if (t.kind === 'missed_call') acts.push(`<button class="btn btn-line btn-small" data-op="callback" data-task="${t.id}">${t.note ? 'Log another callback' : 'Log a callback'}</button>`);
      if (t.kind === 'sms' && !t.reply) acts.push(`<button class="btn btn-red btn-small" data-op="reply" data-task="${t.id}">Reply</button>`);
      acts.push(`<button class="btn btn-line btn-small" data-op="handle" data-task="${t.id}" data-version="${t.version}">Mark handled</button>`);
      acts.push(`<button class="linkbtn" data-op="reassign" data-task="${t.id}" data-to="${rep === 'dana' ? 'luis' : 'dana'}">Hand to ${rep === 'dana' ? 'Luis' : 'Dana'}</button>`);
    }
    let own = '';
    if (mine) own = `<span class="owner">Yours</span>`;
    if (other) own = `<span class="owner other">Taken by ${esc(NAMES[t.owner])}</span>`;
    const reply = t.reply ? `<span class="chip ${t.reply.status === 'delivered' || t.reply.status === 'read' ? 'ok' : t.reply.error_code ? 'bad' : ''}">${esc(statusWord(t.reply))}</span>` : '';
    return `<li class="item k-${t.kind}${other ? ' theirs' : ''}${t.leadId && t.leadId === focusId ? ' focus' : ''}${fresh.has(t.id) ? ' fresh' : ''}" data-lead="${t.leadId || ''}">
      <div class="item-top"><span>${KIND[t.kind] || t.kind}</span><time>${hm(t.openedAt)}</time></div>
      <p class="who">${esc(t.seller || 'Unmatched caller')}</p>
      ${t.street ? `<p class="sub">${esc(t.street)}${t.city ? `, ${esc(t.city)}` : ''}</p>` : ''}
      ${body}
      ${t.note ? `<p class="sub">${esc(t.note)}</p>` : ''}
      <div class="acts">${own}${reply}${acts.join('')}</div></li>`;
  }

  function renderDesk(rep) {
    const el = document.querySelector(`.desk[data-rep="${rep}"]`);
    if (!el) return;
    const c = clients[rep];
    const s = c.state;
    const focused = document.activeElement && el.contains(document.activeElement) ? document.activeElement.dataset.key : null;
    const conn = { live: 'Connected, own live connection', connecting: 'Connecting…', reconnecting: 'Reconnecting…', off: 'Offline (you disconnected)' }[c.status];
    const note = notes[rep] && notes[rep].until > Date.now() ? notes[rep] : null;
    let html = `<header class="desk-head"><span class="badge">${NAMES[rep][0]}</span><div><h2>${NAMES[rep]}</h2><p class="conn ${c.status}">${conn}</p></div>
      <button class="linkbtn" data-conn="${rep}" data-key="conn">${c.status === 'off' ? 'Reconnect' : 'Disconnect'}</button></header>`;
    if (note) html += `<p class="note ${note.kind}">${esc(note.text)}</p>`;
    if (!s) { el.innerHTML = html + '<p class="note">Connecting to this visit\'s desk…</p>'; return; }
    for (const r of s.ringing.filter((x) => x.rep === rep)) {
      const l = s.leads[r.leadId];
      html += `<div class="ring"><span class="bell">${BELL}</span><b>Incoming: ${esc(l?.people[0]?.name || 'caller')}</b><span>${esc(r.line)}. In this scene ${NAMES[rep]} is on another call.</span></div>`;
    }
    html += `<h3>Shared inbox <span class="num">${s.inbox.length}</span></h3><ul class="inbox">${s.inbox.length ? s.inbox.map((t) => itemHtml(t, rep, s)).join('') : '<li class="none">Nothing waiting. Missed calls and unanswered texts land here, on every desk.</li>'}</ul>`;
    const q = s.queues[rep] || [];
    html += `<h3>${NAMES[rep]}'s next calls</h3><ol class="queue">${q.map((x, i) => `<li data-lead="${x.leadId}" class="${fresh.has(`q${rep}${x.leadId}${i}`) ? 'moved' : ''}"><span class="rank num">${i + 1}</span><span><span class="q-street">${esc(x.street)}${x.city ? `, ${esc(x.city)}` : ''}</span><span class="q-why">${esc(x.reason)}</span></span></li>`).join('')}</ol>`;
    el.innerHTML = html;
    el.querySelectorAll('button[data-op]').forEach((b) => { b.dataset.key = `${b.dataset.op}-${b.dataset.task}`; });
    if (focused) { const b = el.querySelector(`[data-key="${CSS.escape(focused)}"]`); if (b) b.focus(); }
  }

  const prevQueue = {};
  function trackQueue() {
    for (const rep of REPS) {
      const q = clients[rep].state?.queues[rep]; if (!q) continue;
      const key = q.map((x) => x.leadId).join(',');
      if (prevQueue[rep] && prevQueue[rep] !== key) q.forEach((x, i) => { if (prevQueue[rep].split(',')[i] !== String(x.leadId)) fresh.add(`q${rep}${x.leadId}${i}`); });
      prevQueue[rep] = key;
    }
  }

  function renderWire(s) {
    const ol = $('#wire');
    if (!s || !s.wire.length) { ol.innerHTML = '<li class="empty">Nothing yet. Each webhook appears here with its signature check and what the desk did with it.</li>'; return; }
    ol.innerHTML = s.wire.map((w) => `<li><time class="wire-time">${hm(w.at)}</time><span class="w-hook">${esc(w.hook === 'form' ? 'website form' : w.hook === 'api' ? 'outgoing text' : w.hook)}</span><span class="w-sum">${esc(w.summary)}</span><span class="w-sig ${w.sig === 'rejected' ? 'rejected' : w.sig === 'n/a' ? 'na' : ''}">${w.sig === 'valid' ? '✓ signed' : w.sig === 'rejected' ? '✗ refused' : 'not Twilio'}</span><span class="w-verdict t-${w.tone}">${esc(w.verdict)}</span></li>`).join('');
  }

  let raf = 0;
  function render() {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      const p = primary(); const s = p && p.state;
      if (s && s.focus !== lastServerFocus) { lastServerFocus = s.focus; userFocus = null; }
      trackQueue();
      renderBeats(s); renderHouse(s); REPS.forEach(renderDesk); renderWire(s);
      const sw = document.querySelector('.switch');
      if (sw) sw.querySelectorAll('button').forEach((b) => {
        const other = b.dataset.show !== mobileRep;
        const waiting = s && s.inbox.some((t) => !t.owner);
        b.setAttribute('aria-selected', String(!other));
        b.innerHTML = `${NAMES[b.dataset.show]}'s desk${other && waiting ? '<span class="dot" aria-label="items waiting"></span>' : ''}`;
      });
      $('#stage').classList.toggle('show-dana', mobileRep === 'dana');
      $('#stage').classList.toggle('show-luis', mobileRep === 'luis');
      pressStamp = null; fresh.clear();
    });
  }

  // ---------- input ----------
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-op]');
    if (b) {
      e.stopPropagation();
      const rep = b.dataset.rep || b.closest('.desk')?.dataset.rep;
      if (!clients[rep]) return;
      b.disabled = true;
      const r = await clients[rep].act(b.dataset.op, Number(b.dataset.task), { version: Number(b.dataset.version || 0), to: b.dataset.to, target: b.dataset.target });
      if (!r.ok) notes[rep] = { kind: 'err', text: r.msg || 'That did not go through.', until: Date.now() + 6000 };
      if (!r.ok && b.closest('.house')) { pageNote = { text: `${NAMES[rep]}: ${r.msg || 'that did not go through.'}`, until: Date.now() + 6000 }; }
      else if (b.dataset.op === 'handle') notes[rep] = { kind: 'flash', text: 'Handled. It left every desk.', until: Date.now() + 3500 };
      b.disabled = false; render();
      return;
    }
    const cb = e.target.closest('button[data-conn]');
    if (cb) { const c = clients[cb.dataset.conn]; if (c.status === 'off') c.rejoin(); else c.drop(); return; }
    const sw = e.target.closest('.switch button');
    if (sw) { mobileRep = sw.dataset.show; render(); return; }
    const row = e.target.closest('[data-lead]');
    if (row && row.dataset.lead) { userFocus = Number(row.dataset.lead); render(); if (innerWidth <= 760) $('#house').scrollIntoView({ behavior: 'smooth', block: 'start' }); }
  });
  // Replay and Reset go through whichever desk is still connected; with both cut, the page says so.
  function control(t) {
    const c = liveClient();
    if (!c || !c.send({ t })) { pageNote = { text: 'Both desks are offline. Press Reconnect on one of them first.', until: Date.now() + 6000 }; render(); return; }
    pageNote = null; userFocus = null; replaying = t === 'replay'; render();
  }
  $('#replay').addEventListener('click', () => control('replay'));
  $('#reset').addEventListener('click', () => control('reset'));
  const nt = $('#newtab');
  if (view) { nt.textContent = 'Back to both desks'; nt.href = `${location.pathname}?s=${sid}`; nt.removeAttribute('target'); }
  else nt.href = `${location.pathname}?s=${sid}&view=luis`;
  if (view) {
    $('#stage').classList.add('solo');
    document.querySelector(`.desk[data-rep="${view === 'dana' ? 'luis' : 'dana'}"]`).remove();
    document.querySelector('.switch').remove();
  }
  setInterval(() => {
    let gone = false;
    for (const k in notes) if (notes[k].until < Date.now()) { delete notes[k]; gone = true; }
    if (pageNote && pageNote.until < Date.now()) { pageNote = null; gone = true; }
    if (gone) render();
  }, 1000);

  // ---------- section 2 ----------
  const CARD_FILES = { duplicates: 'test/duplicates.test.js', lost: 'test/lost-leads.test.js', missed: 'test/missed-calls.test.js', integrations: 'test/integrations.test.js', slow: 'test/slow-screens.test.js' };
  fetch(`${BASE}proof.json`, { cache: 'no-cache' }).then((r) => r.ok ? r.json() : null).catch(() => null).then((proof) => {
    const repo = 'https://github.com/fred1433/jco-call-desk';
    if (proof) $('#proofline').innerHTML = `Tests run on commit <a href="${repo}/commit/${esc(proof.sha)}">${esc(proof.short)}</a> (${esc(proof.date)}): ${proof.tests.passed} of ${proof.tests.total} pass. Each of the ${proof.mutants.total} defenses was removed one at a time; the tests caught ${proof.mutants.caught} of ${proof.mutants.total}.`;
    document.querySelectorAll('.fail').forEach((card) => {
      const k = card.dataset.card; const c = proof?.cards[k];
      const box = card.querySelector('.fail-proof');
      let html = '';
      if (c) html += `<p class="result${c.passed === c.total ? '' : ' ko'}">${c.passed} of ${c.total} tests pass <small>commit ${esc(proof.short)}</small></p>`;
      if (k === 'slow' && proof) {
        const b = proof.bench;
        html += `<p class="bench-label">Database query time, measured locally</p><p class="bench">Next calls <b>${b.queue_p95_ms} ms</b>, inbox <b>${b.inbox_p95_ms} ms</b></p><p class="result"><small>95th percentile over ${b.runs} reads, ${b.leads.toLocaleString('en-US')} fictional leads, ${b.calls.toLocaleString('en-US')} calls. Measured on ${esc(proof.machine)}, same schema as the live desk. The test fails above ${b.budgets.queue} ms and ${b.budgets.inbox} ms, or if either index goes unused.</small></p>`;
      }
      if (c) html += `<p class="result"><small>Defenses removed one at a time and caught: ${c.mutants.filter((m) => m.caught).length} of ${c.mutants.length}</small></p>`;
      html += `<button class="btn btn-line btn-small" type="button" data-lab="${k}">${k === 'slow' ? 'Ask the live database' : 'Replay it live'}</button>`;
      html += `<div class="links"><a href="${repo}/blob/${esc(proof?.sha || 'main')}/${CARD_FILES[k]}">Read the tests</a></div>`;
      box.innerHTML = html;
      const out = document.createElement('ol'); out.className = 'replay'; out.hidden = true; out.setAttribute('aria-live', 'polite');
      card.appendChild(out);
    });
  });

  document.addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-lab]');
    if (!b) return;
    const card = b.closest('.fail'); const out = card.querySelector('.replay');
    b.disabled = true; const label = b.textContent; b.textContent = 'Running…';
    out.hidden = false; out.innerHTML = '';
    let r;
    try { const res = await fetch(`${BASE}api/s/${sid}/lab/${b.dataset.lab}`, { method: 'POST' }); r = await res.json(); }
    catch { r = { pass: false, lines: [{ ok: false, text: 'Could not reach the desk. Check the connection and try again.' }] }; }
    for (const l of r.lines) {
      const li = document.createElement('li'); li.className = l.ok === false ? 'ko' : l.ok == null ? 'info' : '';
      li.textContent = l.text; out.appendChild(li);
      await new Promise((ok) => setTimeout(ok, matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 160));
    }
    const v = document.createElement('li'); v.className = 'verdict';
    v.textContent = r.pass ? 'Every check held, just now, on a fresh desk on this server.' : 'A check failed on this run. That is a bug; the line above says where.';
    out.appendChild(v);
    b.disabled = false; b.textContent = label;
  });
})();

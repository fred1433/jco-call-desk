// Removes each defense, one at a time, in a scratch copy of the repo, and checks that the test suite then fails.
// A defense whose removal leaves the suite green is reported as NOT CAUGHT. Usage: npm run mutants
import { cpSync, mkdtempSync, readFileSync, writeFileSync, symlinkSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const MUTANTS = [
  ['duplicates', 'Numbers are not normalized', 'src/norm.js', "const d = String(raw).replace(/\\D/g, '');", 'const d = String(raw);'],
  ['duplicates', 'Street suffixes are not normalized', 'src/norm.js', 'if (i === last && SUFFIX[w]) return SUFFIX[w];', ''],
  ['duplicates', 'A shared number is merged into the first person', 'src/desk.js', "return { leadId: null, contactId: null, matched: 'ambiguous'", "return { leadId: this.leadsOfContact(cs[0].id)[0]?.id, contactId: cs[0].id, matched: 'one'"],
  ['lost', 'Closing ignores the version the rep saw', 'src/desk.js', 'AND owner = ? AND version = ? RETURNING lead_id', 'AND owner = ? AND ? IS NOT NULL RETURNING lead_id'],
  ['lost', 'An unknown caller gets no lead', 'src/desk.js', "return { ...this.leadForUnknown(e164, raw, line, label), matched: 'new', e164 };", "return { leadId: null, contactId: null, matched: 'new', e164, candidates: [] };"],
  ['lost', '"delivered" closes the text task', 'src/desk.js', "this.emit('sms.status', {", "if (p.MessageStatus === 'delivered') this.db.run(\"UPDATE tasks SET state = 'handled' WHERE reply_sid = ?\", p.MessageSid); this.emit('sms.status', {"],
  ['missed', 'Claiming is not atomic', 'src/desk.js', "AND state = 'open' AND owner IS NULL RETURNING", "AND state = 'open' RETURNING"],
  ['missed', 'Missed calls ignore DialCallStatus', 'src/desk.js', "const missed = p.DialBridged === 'false' || NOBODY_ANSWERED.has(p.DialCallStatus);", 'const missed = true;'],
  ['missed', 'An offline rep is still dialed', 'src/desk.js', 'if (!online.has(rep)) {', 'if (false) {'],
  ['missed', 'The reconnect cursor replays the last event', 'src/desk.js', 'FROM events WHERE seq > ? ORDER BY seq', 'FROM events WHERE seq >= ? ORDER BY seq'],
  ['missed', 'The seller hanging up closes the missed call', 'src/desk.js', "this.emit('call.status', {", "if (leg === 'parent' && terminal(p.CallStatus)) this.db.run(\"UPDATE tasks SET state = 'handled' WHERE ref_sid = ?\", call.call_sid); this.emit('call.status', {"],
  ['integrations', 'Call progress can move backwards', 'src/desk.js', 'if (cur && terminal(cur) && !terminal(p.CallStatus)) apply = false;', ''],
  ['integrations', 'SequenceNumber is ignored', 'src/desk.js', ': seq > curSeq;', ': true;'],
  ['integrations', 'Text status can move backwards', 'src/desk.js', 'if (rank <= m.status_rank)', 'if (false)'],
  ['integrations', 'Duplicate webhooks are applied again', 'src/desk.js', 'if (seen) {', 'if (false) {'],
  ['integrations', 'A missing signature is accepted', 'src/signature.js', 'if (!header) return false;', 'if (!header) return true;'],
  ['integrations', 'The signature is checked on any URL the request claims', 'src/runner.js', 'const ok = await isValidSignature(this.token, this.url(hook), params, header);', 'const ok = !!header;'],
  ['slow', 'No index on a rep\'s live leads', 'src/schema.js', "`CREATE INDEX IF NOT EXISTS idx_leads_rep_active ON leads (assigned_rep) WHERE status = 'active'`,", ''],
  ['slow', 'No index on open work', 'src/schema.js', "`CREATE INDEX IF NOT EXISTS idx_tasks_open ON tasks (opened_at) WHERE state = 'open'`,", ''],
  ['slow', 'The next-calls rule forgets promised callbacks', 'src/desk.js', 'WHEN callback_due IS NOT NULL AND callback_due <= now THEN 0 WHEN', 'WHEN callback_due IS NOT NULL AND callback_due <= now THEN 9 WHEN'],
  ['duplicates', 'A form after an unknown call opens a second lead', 'src/desk.js', 'const waiting = key ? this.db.one(', 'const waiting = false ? this.db.one('],
  ['duplicates', 'A seller with two houses is filed on the latest one', 'src/desk.js', 'if (leadIds.length > 1) return {', 'if (leadIds.length > 1) return { leadId: leadIds[0], contactId: cs[0].id, matched: \'one\', e164 }; if (false) return {'],
  ['lost', 'A caller to match can be closed unmatched', 'src/desk.js', "if (m && m.kind === 'match' && m.state === 'open') return", 'if (false) return'],
  ['lost', 'A closed match still counts as filed', 'src/desk.js', "t.ref_sid = c.call_sid AND t.kind = 'match' AND t.state = 'open'", "t.ref_sid = c.call_sid AND t.kind = 'match'"],
  ['lost', 'A new text after a reply cannot be answered', 'src/desk.js', 'version = version + 1, reply_sid = NULL, detail', 'version = version + 1, detail'],
  ['lost', 'Two heirs share one text thread', 'src/desk.js', "AND state = 'open' AND json_extract(detail, '$.from') = ?\", id.leadId, from);", "AND state = 'open' AND ? IS NOT NULL\", id.leadId, from);"],
  ['missed', 'A seller who hangs up during the ring leaves no missed call', 'src/desk.js', "if (leg === 'rep' && NOBODY_ANSWERED.has(p.CallStatus)", "if (false && NOBODY_ANSWERED.has(p.CallStatus)"],
  ['missed', 'A claimed call stays on the other rep\'s list', 'src/desk.js', 'AND (t.owner IS NULL OR t.owner = me.rep) GROUP BY', 'GROUP BY'],
];

export function runMutants({ quiet = false } = {}) {
  const results = [];
  for (const [card, name, file, from, to] of MUTANTS) {
    const dir = mkdtempSync(join(tmpdir(), 'mutant-'));
    for (const d of ['src', 'test', 'tools']) cpSync(join(root, d), join(dir, d), { recursive: true });
    cpSync(join(root, 'package.json'), join(dir, 'package.json'));
    symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'));
    const path = join(dir, file);
    const src = readFileSync(path, 'utf8');
    if (!src.includes(from)) { results.push({ card, name, caught: false, error: 'pattern not found' }); continue; }
    writeFileSync(path, src.replace(from, to));
    const r = spawnSync(process.execPath, ['--test', 'test/*.test.js'], { cwd: dir, encoding: 'utf8' });
    const failed = (r.stdout.match(/^✖ (.+?) \(\d/gm) || []).map((l) => l.replace(/^✖ /, '').replace(/ \(\d.*$/, ''));
    results.push({ card, name, caught: r.status !== 0, failing: [...new Set(failed)].slice(0, 3) });
    if (!quiet) console.log(`${r.status !== 0 ? 'caught    ' : 'NOT CAUGHT'}  [${card}] ${name}${failed[0] ? `  <- ${failed[0]}` : ''}`);
  }
  return results;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const res = runMutants();
  mkdirSync(join(root, '.proof'), { recursive: true });
  writeFileSync(join(root, '.proof/mutants.json'), JSON.stringify(res, null, 1));
  const missed = res.filter((r) => !r.caught);
  console.log(`\n${res.length - missed.length} of ${res.length} removed defenses caught by the tests.`);
  process.exit(missed.length ? 1 : 0);
}

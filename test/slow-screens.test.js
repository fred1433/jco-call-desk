// Card "Screens that crawl once there are years of leads".
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fill, measure } from '../tools/bench-lib.js';
import { makeDesk } from './helpers.js';
import { slowScreens } from '../src/lab.js';
import { Desk, BASE } from '../src/desk.js';

// Budgets for the 95th percentile, in milliseconds, on 50,000 leads. Generous on purpose: CI machines are slow.
const QUEUE_BUDGET_MS = 30;
const INBOX_BUDGET_MS = 10;

test('[slow] 50,000 fictional leads: both screens use their index and stay under budget', () => {
  const { desk, counts } = fill(50000);
  const m = measure(desk);
  assert.ok(m.queue_plan.some((d) => /USING INDEX idx_leads_rep_active/.test(d)), m.queue_plan.join(' | '));
  assert.ok(m.inbox_plan.some((d) => /USING INDEX idx_tasks_open/.test(d)), m.inbox_plan.join(' | '));
  assert.ok(m.queue_p95_ms < QUEUE_BUDGET_MS, `queue p95 ${m.queue_p95_ms} ms`);
  assert.ok(m.inbox_p95_ms < INBOX_BUDGET_MS, `inbox p95 ${m.inbox_p95_ms} ms`);
  mkdirSync('.proof', { recursive: true });
  writeFileSync('.proof/bench.json', JSON.stringify({ ...counts, ...m, budgets: { queue: QUEUE_BUDGET_MS, inbox: INBOX_BUDGET_MS } }, null, 1));
});

test('[slow] the next-calls rule: an overdue promised callback stays above a fresh missed call', () => {
  const { desk } = makeDesk();
  const a = desk.db.tx(() => desk.ingestForm({ name: 'Ron', phone: '313-555-0119', street: '1 Hasselvane St', city: 'Redford' }));
  const b = desk.db.tx(() => desk.ingestForm({ name: 'Denise', phone: '586-555-0142', street: '1418 Quillmoor Ct', city: 'Roseville' }));
  desk.db.run("UPDATE leads SET assigned_rep = 'dana', callback_due = ?", BASE + 60e3);
  desk.db.run('UPDATE leads SET callback_due = NULL WHERE id = ?', b.leadId);
  desk.setMeta('clock', BASE + 120e3);
  desk.openTask('missed_call', 'CA' + '1'.repeat(32), b.leadId, { line: 'Google Ads line' });
  const q = desk.queue('dana');
  assert.equal(q[0].leadId, a.leadId);
  assert.match(q[0].reason, /^Promised callback 8:01/);
  assert.equal(q[1].leadId, b.leadId);
  assert.match(q[1].reason, /^Missed call 8:02/);
});

test('[slow] the live replay passes', () => {
  const { desk } = makeDesk();
  const r = slowScreens(desk);
  assert.ok(r.pass, JSON.stringify(r.lines, null, 1));
});

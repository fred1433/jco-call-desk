// npm run bench [leads]: fills the desk schema with fictional history and prints the p95 of both screens.
import { fill, measure } from './bench-lib.js';
const arg = process.argv[2];
const leads = arg === undefined ? 50000 : Number(arg);
if (!Number.isInteger(leads) || leads < 100 || leads > 2000000) { console.error('Usage: npm run bench [leads], between 100 and 2000000'); process.exit(2); }
const t0 = Date.now();
const { desk, counts } = fill(leads);
const m = measure(desk);
console.log(`Filled ${counts.leads} leads, ${counts.calls} calls, ${counts.tasks} tasks (${counts.open} open) in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
console.log(`Next-calls list  p95 ${m.queue_p95_ms} ms over ${m.runs} reads   plan: ${m.queue_plan.filter((d) => /INDEX/.test(d)).join('; ')}`);
console.log(`Shared inbox     p95 ${m.inbox_p95_ms} ms over ${m.runs} reads   plan: ${m.inbox_plan.join('; ')}`);

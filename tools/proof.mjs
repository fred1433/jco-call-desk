// Runs the whole suite and the mutants on the current commit, then writes site/proof.json for the page.
// Refuses to run on uncommitted code: the page must point at the exact commit that was tested.
import { run } from 'node:test';
import { readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { cpus } from 'node:os';
import { relative } from 'node:path';
import { runMutants } from './mutants.mjs';

const dirty = execSync('git status --porcelain -- src test tools worker.js package.json', { encoding: 'utf8' }).trim();
if (dirty) { console.error('Commit the code first; uncommitted changes:\n' + dirty); process.exit(1); }
const sha = execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim();

rmSync('.proof/bench.json', { force: true });
const files = readdirSync('test').filter((f) => f.endsWith('.test.js')).sort().map((f) => `test/${f}`);
const tests = [];
for await (const ev of run({ files, concurrency: false })) {
  if ((ev.type === 'test:pass' || ev.type === 'test:fail') && ev.data.nesting === 0 && ev.data.name.startsWith('[')) {
    const m = /^\[(\w+)\] (.*)$/.exec(ev.data.name);
    tests.push({ card: m[1], name: m[2], ok: ev.type === 'test:pass', file: relative(process.cwd(), ev.data.file || '') });
  }
}
const mutants = runMutants({ quiet: true });
const bench = JSON.parse(readFileSync('.proof/bench.json', 'utf8'));
const cards = {};
for (const t of tests) {
  const c = (cards[t.card] ||= { passed: 0, total: 0, files: [], tests: [], mutants: [] });
  c.total++; if (t.ok) c.passed++;
  if (!c.files.includes(t.file)) c.files.push(t.file);
  c.tests.push({ name: t.name, ok: t.ok });
}
for (const m of mutants) cards[m.card]?.mutants.push({ name: m.name, caught: m.caught });
const proof = {
  sha, short: sha.slice(0, 7), date: new Date().toISOString().slice(0, 10),
  machine: `${cpus()[0].model.trim()}, Node ${process.version}, node:sqlite`,
  tests: { passed: tests.filter((t) => t.ok).length, total: tests.length },
  mutants: { caught: mutants.filter((m) => m.caught).length, total: mutants.length },
  bench: { leads: bench.leads, calls: bench.calls, tasks: bench.tasks, open: bench.open, runs: bench.runs, queue_p95_ms: bench.queue_p95_ms,
    inbox_p95_ms: bench.inbox_p95_ms, budgets: bench.budgets, queue_plan: bench.queue_plan, inbox_plan: bench.inbox_plan },
  cards,
};
writeFileSync('site/proof.json', JSON.stringify(proof, null, 1) + '\n');
console.log(`proof.json: ${proof.tests.passed}/${proof.tests.total} tests, ${proof.mutants.caught}/${proof.mutants.total} mutants caught, queue p95 ${bench.queue_p95_ms} ms, inbox p95 ${bench.inbox_p95_ms} ms, commit ${proof.short}`);
if (proof.tests.passed !== proof.tests.total || proof.mutants.caught !== proof.mutants.total) process.exit(1);

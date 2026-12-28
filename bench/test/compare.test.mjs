import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareJobs, renderComparison } from '../lib/compare.mjs';

const model = (label, accuracy, extra = {}) => ({
  label, accuracy, accuracyInterval: { low: accuracy - 0.02, high: accuracy + 0.02 }, billExactRate: 0.5,
  latency: { p50: 1000, p95: 2000 }, costPerReceipt: 0.001, ...extra,
});
const summary = (name, models, job = {}) => ({
  job: { name, adapter: 'openrouter', dataset: { digest: 'd1' }, promptHash: 'p1', attempts: 3, trialsPlanned: 9, trialsFinished: 9, ...job }, models,
});

test('deltas are B minus A, for models in both jobs', () => {
  const comparison = compareJobs(
    summary('old', [model('a/one', 0.8), model('a/gone', 0.5)]),
    summary('new', [model('a/new', 0.7), model('a/one', 0.9, { latency: { p50: 1500, p95: 1800 }, costPerReceipt: 0.003 })]),
  );
  assert.equal(comparison.comparable, true);
  assert.deepEqual(comparison.warnings, []);
  assert.deepEqual([comparison.onlyInA, comparison.onlyInB], [['a/gone'], ['a/new']]);
  const [{ label, delta }] = comparison.rows;
  assert.equal(label, 'a/one');
  assert.equal(delta.accuracy.toFixed(3), '0.100');
  assert.deepEqual([delta.billExactRate, delta.p50, delta.p95, delta.costPerReceipt.toFixed(3)], [0, 500, -200, '0.002']);
  const text = renderComparison(comparison);
  assert.match(text, /80\.0→90\.0 \(\+10\.0\) {2}/);
  assert.match(text, /1\.0→1\.5 \(\+0\.5\)/);
  assert.match(text, /50→50 \(=\)/);
  assert.match(text, /Only in A: a\/gone/);
});

test('warns when the receipts, the prompt or the attempts differ', () => {
  const base = summary('a', [model('a/one', 0.8)]);
  const against = (job) => compareJobs(base, summary('b', [model('a/one', 0.8)], job));
  const receipts = against({ dataset: { digest: 'd2' } });
  assert.equal(receipts.comparable, false);
  assert.match(receipts.warnings.join(), /different receipts/);
  const prompt = against({ promptHash: 'p2' });
  assert.equal(prompt.comparable, true);
  assert.match(prompt.warnings.join(), /prompts differ/);
  assert.match(against({ attempts: 1 }).warnings.join(), /attempts differs \(3 and 1\)/);
  const mock = against({ adapter: 'mock' });
  assert.equal(mock.comparable, false);
  assert.match(mock.warnings.join(), /Job B: MADE-UP NUMBERS/);
  assert.match(against({ trialsFinished: 2 }).warnings.join(), /Job B: INCOMPLETE/);
});

test('unknown numbers give no delta, and overlapping intervals are marked', () => {
  const blank = model('a/one', null, { accuracyInterval: { low: null, high: null }, billExactRate: null, latency: { p50: null, p95: null }, costPerReceipt: null });
  const comparison = compareJobs(summary('a', [blank]), summary('b', [model('a/one', 0.8)]));
  assert.deepEqual(new Set(Object.values(comparison.rows[0].delta)), new Set([null]));
  assert.doesNotMatch(renderComparison(comparison), /NaN|null|undefined/);
  const near = compareJobs(summary('a', [model('a/one', 0.8)]), summary('b', [model('a/one', 0.81)]));
  assert.match(renderComparison(near), /80\.0→81\.0 \(\+1\.0\) ~/);
});

test('jobs with no model in common', () => {
  const text = renderComparison(compareJobs(summary('a', [model('a/one', 0.8)]), summary('b', [])));
  assert.match(text, /No model is in both jobs/);
});

test('formats, and the table width', () => {
  const label = 'google/gemini-3.1-flash-lite-preview-09-2026@minimal';
  const slow = { latency: { p50: 12_340, p95: 88_000 }, costPerReceipt: 0.0123 };
  const comparison = compareJobs(
    summary('a', [model(label, 0.8, slow)]),
    summary('b', [model(label, 0.9, { latency: { p50: 45_600, p95: 61_000 }, costPerReceipt: 0.0456 })], { promptHash: 'p2', attempts: 5 }),
  );
  const table = renderComparison(comparison, 'table');
  assert.ok(table.split('\n').every((line) => [...line].length <= 110), table);
  assert.match(renderComparison(comparison, 'md'), /\| model \| accuracy % \|/);
  assert.deepEqual(JSON.parse(renderComparison(comparison, 'json')), JSON.parse(JSON.stringify(comparison)));
  assert.throws(() => renderComparison(comparison, 'csv'), /Unknown format/);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bootstrapInterval, mean, percentile, stdev, summariseLatency } from '../lib/stats.mjs';

test('mean and sample standard deviation', () => {
  assert.equal(mean([1, 2, 3, 6]), 3);
  assert.equal(stdev([2, 4, 4, 4, 5, 5, 7, 9]).toFixed(6), '2.138090');
  assert.equal(stdev([5, 5, 5]), 0);
});

test('no data gives null, not NaN', () => {
  assert.deepEqual([mean([]), mean([null, undefined, NaN]), stdev([]), stdev([4]), percentile([], 50)], [null, null, null, null, null]);
  assert.deepEqual(summariseLatency([]), { n: 0, mean: null, stdev: null, min: null, p50: null, p95: null, max: null });
});

test('percentile interpolates and does not reorder its input', () => {
  const values = [40, 10, 30, 20];
  assert.deepEqual([0, 50, 100, 25].map((p) => percentile(values, p)), [10, 25, 40, 17.5]);
  assert.deepEqual(values, [40, 10, 30, 20]);
  assert.equal(percentile([10, 9, 100], 50), 10);
  assert.equal(percentile([7], 95), 7);
});

test('latency summary', () => {
  const { n, min, p50, p95, max, mean: average } = summariseLatency([1000, 2000, 3000, NaN]);
  assert.deepEqual([n, min, p50, p95, max, average], [3, 1000, 2000, 2900, 3000, 2000]);
});

test('the bootstrap interval is repeatable and holds the mean', () => {
  const groups = [[1, 1, 0.9], [0.5, 0.6, 0.4], [0.8, 0.8, 0.8], [0.95, 1, 1], [0.2, 0.3, 0.1]];
  const interval = bootstrapInterval(groups, { seed: 5 });
  assert.deepEqual(bootstrapInterval(groups, { seed: 5 }), interval);
  // Few redraws, so that two seeds cannot land on the same ends by chance.
  assert.notDeepEqual(bootstrapInterval(groups, { seed: 5, iterations: 25 }), bootstrapInterval(groups, { seed: 6, iterations: 25 }));
  assert.ok(interval.low < mean(groups.flat()) && mean(groups.flat()) < interval.high);
  assert.ok(interval.low >= 0 && interval.high <= 1);
  const wider = bootstrapInterval(groups, { seed: 5, level: 0.99 });
  assert.ok(wider.low <= interval.low && wider.high >= interval.high);
});

test('the bootstrap redraws tasks, not attempts', () => {
  // Attempts vary a lot but every task has the same mean, so there is no doubt between tasks.
  assert.deepEqual(bootstrapInterval([[0, 1], [1, 0], [0, 1]]), { low: 0.5, high: 0.5 });
});

test('one task gives no interval', () => {
  const none = { low: null, high: null };
  assert.deepEqual([bootstrapInterval([]), bootstrapInterval([[1, 0.5]]), bootstrapInterval([[1], []])], [none, none, none]);
});

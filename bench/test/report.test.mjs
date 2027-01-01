import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rankModels, renderReport, renderTrialDetail, summariseJob } from '../lib/report.mjs';
import { scoreExtraction, zeroScore } from '../lib/score.mjs';

const TASKS = ['cafe', 'diner', 'pub', 'tacos'];
const model = (label) => {
  const [id, effort = null] = label.split('@');
  return { id, effort, label, name: id.split('/')[1], inputPrice: null, outputPrice: null };
};
const trial = (label, taskId, attempt, accuracy, extra = {}) => ({
  schemaVersion: 1, trialId: `${taskId}__${label}__${attempt}`, taskId, attempt, model: model(label), status: 'completed', error: null,
  latencyMs: 1000 * attempt, costUsd: 0.001, costSource: 'reported',
  usage: { inputTokens: 1000, outputTokens: 200, reasoningTokens: null }, score: { accuracy, billExact: accuracy === 1 }, ...extra,
});
const failure = (label, taskId, attempt, kind = 'timeout', extra = {}) => trial(label, taskId, attempt, 0, {
  status: 'error', error: { kind, message: `${kind} happened` }, latencyMs: 90_000, costUsd: null, usage: null, ...extra,
});
const job = (labels, trials, config = {}) => ({
  dir: '/tmp/x', trials,
  config: {
    name: 'demo', createdAt: '2026-01-02T03:04:05.000Z', adapter: 'openrouter', attempts: 2, taskIds: TASKS,
    dataset: { name: 'starter', version: '1.0', digest: 'sha256:abc' }, prompt: { hash: 'sha256:0123456789abcdef' }, models: labels.map(model), ...config,
  },
});
const steady = (label, accuracy, extra) => TASKS.flatMap((task) => [1, 2].map((attempt) => trial(label, task, attempt, accuracy, extra)));
const lines = (text) => text.split('\n');
const longest = (text) => Math.max(...lines(text).map((line) => [...line].length));

test('summarises one model', () => {
  const summary = summariseJob(job(['a/one'], steady('a/one', 1)));
  const [one] = summary.models;
  assert.deepEqual([one.trials, one.completed, one.failed, one.accuracy, one.billExactRate, one.rank, one.onFrontier], [8, 8, 0, 1, 1, 1, true]);
  assert.deepEqual(one.tokens, { input: 1000, output: 200, reasoning: null });
  assert.equal(one.latency.p50, 1500);
  assert.equal(summary.job.dataset.digest, 'sha256:abc');
  assert.equal(summary.job.promptHash, 'sha256:0123456789abcdef');
  assert.deepEqual([summary.job.name, summary.job.attempts, summary.job.trialsPlanned, summary.job.trialsFinished], ['demo', 2, 8, 8]);
  assert.match(renderReport(summary), /Only one model gave results/);
});

test('a failed trial counts as 0 for accuracy, not for speed, and keeps its cost', () => {
  const trials = [trial('a/one', 'cafe', 1, 1), failure('a/one', 'diner', 1, 'http'), failure('a/one', 'pub', 1, 'unparseable', {
    costUsd: 0.003, score: { accuracy: 0.9, billExact: true },
  })];
  const [one] = summariseJob(job(['a/one'], trials)).models;
  assert.deepEqual([one.completed, one.failed, one.failures], [1, 2, { http: 1, unparseable: 1 }]);
  assert.equal(one.accuracy, 1 / 3);
  assert.equal(one.billExactRate, 1 / 3);
  assert.equal(one.latency.max, 1000);
  assert.equal(one.costTotal, 0.004);
  assert.equal(one.costPerReceipt, 0.002);
});

test('unknown costs stay unknown, and rank last on cost', () => {
  const summary = summariseJob(job(['a/free', 'a/paid'], [...steady('a/free', 1, { costUsd: null }), ...steady('a/paid', 0.5)]));
  const free = summary.models.find((entry) => entry.label === 'a/free');
  assert.deepEqual([free.costPerReceipt, free.costTotal], [null, null]);
  assert.deepEqual(rankModels(summary.models, 'cost').map((entry) => entry.label), ['a/paid', 'a/free']);
  assert.doesNotMatch(renderReport(summary), /NaN|null|undefined|Infinity/);
});

test('a job where nothing completed, and an empty job, still print', () => {
  const failed = summariseJob(job(['a/one', 'a/two'], ['a/one', 'a/two'].flatMap((label) => TASKS.map((task) => failure(label, task, 1)))));
  const empty = summariseJob(job(['a/one'], []));
  const none = summariseJob(job([], []));
  assert.ok(failed.models.every((entry) => entry.accuracy === 0 && !entry.onFrontier && entry.latency.p50 === null));
  assert.equal(empty.models[0].accuracy, null);
  assert.match(renderReport(failed), /No trial completed/);
  assert.match(renderReport(failed), /4 timeout/);
  for (const summary of [failed, empty, none]) {
    for (const format of ['table', 'md', 'csv']) assert.doesNotMatch(renderReport(summary, format), /NaN|undefined|Infinity/);
  }
});

test('ranks by each metric, with ties and nulls in a fixed order', () => {
  const entry = (label, accuracy, billExactRate, costPerReceipt, p50) => ({ label, accuracy, billExactRate, costPerReceipt, latency: { p50 } });
  const models = [
    entry('d', 0.9, 0.5, 2, 300), entry('c', 0.9, 0.5, 1, 400), entry('b', 0.9, 0.7, 3, 500), entry('a', null, null, null, null), entry('e', 0.7 + 0.2, 0.5, 2, 200),
  ];
  const order = (sort) => rankModels(models, sort).map((model) => model.label).join('');
  assert.equal(order(), 'bceda');
  assert.equal(order('exact'), 'bceda');
  assert.equal(order('cost'), 'cedba');
  assert.equal(order('latency'), 'edcba');
  assert.deepEqual(rankModels(models).map((model) => model.rank), [1, 2, 3, 4, 5]);
  assert.equal(models[0].label, 'd');
  assert.throws(() => rankModels(models, 'vibes'), /Unknown sort/);
});

test('the frontier drops a model that another one beats', () => {
  const summary = summariseJob(job(['a/best', 'a/cheap', 'a/worse'], [
    ...steady('a/best', 0.9), ...steady('a/cheap', 0.6, { costUsd: 0.0001 }), ...steady('a/worse', 0.8, { costUsd: 0.002 }),
  ]));
  assert.deepEqual(summary.models.map((entry) => [entry.label, entry.onFrontier]), [['a/best', true], ['a/worse', false], ['a/cheap', true]]);
});

test('the summary does not depend on the order files were read in', () => {
  const trials = ['a/one', 'a/two'].flatMap((label) => TASKS.flatMap((task, index) => [1, 2].map((n) => trial(label, task, n, 0.31 * index + n / 100))));
  assert.deepEqual(summariseJob(job(['a/one', 'a/two'], [...trials].reverse())), summariseJob(job(['a/one', 'a/two'], trials)));
});

test('says when the top models are too close to call, and when they are not', () => {
  const varied = (label, scores) => TASKS.map((task, index) => trial(label, task, 1, scores[index]));
  const close = summariseJob(job(['a/one', 'a/two', 'a/bad'], [
    ...varied('a/one', [1, 0.7, 0.9, 1]), ...varied('a/two', [0.9, 0.8, 0.9, 0.9]), ...varied('a/bad', [0.1, 0.1, 0.2, 0.1]),
  ]));
  assert.match(renderReport(close), /Too close to call: the accuracy intervals of a\/one and a\/two overlap/);
  // Sorting by cost must not change which models the sentence is about.
  assert.match(renderReport({ ...close, models: rankModels(close.models, 'latency').reverse() }), /of a\/one and a\/two overlap/);

  const clear = summariseJob(job(['a/one', 'a/bad'], [...varied('a/one', [1, 0.9, 0.9, 1]), ...varied('a/bad', [0.1, 0.1, 0.2, 0.1])]));
  assert.match(renderReport(clear), /a\/one leads on accuracy/);

  const single = summariseJob(job(['a/one', 'a/two'], [trial('a/one', 'cafe', 1, 1), trial('a/two', 'cafe', 1, 0.5)]));
  assert.match(renderReport(single), /Too few receipts/);
});

const LONG_LABELS = [
  'google/gemini-3.1-flash-lite-preview-09-2026@minimal', 'google/gemini-3.5-flash-lite', 'google/gemini-3.8-flash@low',
  'openai/gpt-6-luna@low', 'anthropic/claude-haiku-5.5@low', 'qwen/qwen3.5-vl-235b-a22b-instruct:free@high',
];

test('the table stays within 110 columns with six real label lengths', () => {
  const trials = LONG_LABELS.flatMap((label, index) => TASKS.map((task, position) => (index === 5
    ? failure(label, task, 1, 'http')
    : trial(label, task, 1, position === 0 ? 1 : 0.87 + index / 100, { latencyMs: 48_000 + 9000 * position, costUsd: 0.31 }))));
  const text = renderReport(summariseJob(job(LONG_LABELS, trials, { name: 'a-long-job-name-'.repeat(12) })));
  assert.ok(longest(text) <= 110, `${longest(text)} columns\n${text}`);
  for (const title of ['#', 'model', 'accuracy', 'exact', 'p50', 'p95', 'mean±sd', '$/1k', 'failed']) assert.ok(text.includes(title), title);
  assert.match(text, /anthropic\/claude-haiku-5\.5@low/);
  assert.match(text, /…/);
  const table = lines(text).filter((line) => /^\s*[#\d]+ {2}/.test(line));
  assert.equal(table.length, 7);
  assert.equal(new Set(table.map((line) => [...line].length)).size, 1);
});

test('warns about made-up numbers and unfinished jobs', () => {
  const mock = summariseJob(job(['a/one'], steady('a/one', 0.8), { adapter: 'mock' }));
  assert.match(renderReport(mock), /MADE-UP NUMBERS/);
  assert.match(renderReport(mock, 'md'), /MADE-UP NUMBERS/);
  assert.match(renderReport(mock, 'csv'), /,mock$/m);
  assert.match(renderReport(summariseJob(job(['a/one'], steady('a/one', 1).slice(0, 3)))), /INCOMPLETE: 3 of 8/);
});

test('markdown, csv and json', () => {
  const summary = summariseJob(job(['a/one', 'b/x|y'], [...steady('a/one', 1), ...steady('b/x|y', 0.5)]));
  summary.models[0].name = 'One, "the first"';
  const markdown = renderReport(summary, 'md');
  assert.match(markdown, /^# demo/);
  assert.match(markdown, /\| b\/x\\\|y/);
  const csv = lines(renderReport(summary, 'csv').trim());
  assert.equal(csv.length, 3);
  assert.ok(csv[1].includes('"One, ""the first"""'));
  assert.deepEqual(JSON.parse(renderReport(summary, 'json')), JSON.parse(JSON.stringify(summary)));
  assert.throws(() => renderReport(summary, 'pdf'), /Unknown format/);
});

test('trial detail shows only what is wrong', () => {
  const expected = {
    merchant: 'Pine Pub', items: [{ item: 'Beer', price: 14, quantity: 2 }, { item: 'Fries', price: 5, quantity: 1 }, { item: 'Pie', price: 6.5, quantity: 1 }],
    summary: { total: 27, tax: 1.5 },
  };
  const actual = {
    merchant: 'Pine Pub', items: [{ item: 'Beer', price: 7, quantity: 2 }, { item: 'Fr\u001b[31mies', price: 5, quantity: 1 }, { item: 'Gum', price: 1, quantity: 1 }],
    summary: { total: 27, tax: 1.05, gratuity: 4 },
  };
  const text = renderTrialDetail([
    trial('a/one', 'pub', 1, 0.5, { score: scoreExtraction(actual, expected) }),
    trial('a/one', 'pub', 2, 1, { score: scoreExtraction(expected, expected) }),
    failure('a/one', 'pub', 3, 'http', { error: { kind: 'http', httpStatus: 503, message: 'busy' }, score: zeroScore(expected) }),
  ]);
  assert.match(text, /item "Beer": price expected 14\.00, got 7\.00\n/);
  assert.match(text, /missing item: "Pie" x1 6\.50/);
  assert.match(text, /extra item: "Gum" x1 1\.00/);
  assert.match(text, /tax: expected 1\.50, got 1\.05/);
  assert.match(text, /gratuity: expected nothing, got 4\.00/);
  assert.doesNotMatch(text, /total:|merchant:|\u001b/);
  assert.match(text, /attempt 2: 100\.0% accurate, bill exact.*\n {2}no mismatches/);
  assert.match(text, /attempt 3: FAILED\n {2}http 503: busy/);
  assert.match(renderTrialDetail([]), /No trials/);
});

test('replies that a retry replaced count in the total, not in the cost of a receipt', () => {
  const [one] = summariseJob(job(['a/one'], [trial('a/one', 'cafe', 1, 1, { costUsd: 0.001, previousCostUsd: 0.009 })])).models;
  assert.ok(Math.abs(one.costTotal - 0.01) < 1e-12);
  assert.equal(one.costPerReceipt, 0.001);
});

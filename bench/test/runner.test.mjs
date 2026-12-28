import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { createAdapter as createMock } from '../lib/adapters/mock.mjs';
import { AdapterError, createAdapter as createOpenRouter } from '../lib/adapters/openrouter.mjs';
import { createAdapter as createOracle } from '../lib/adapters/oracle.mjs';
import { loadDataset } from '../lib/dataset.mjs';
import { selectModels } from '../lib/models.mjs';
import { buildConfig, defaultJobName, loadJob, pendingTrials, planTrials, runJob } from '../lib/runner.mjs';
import { EXPECTED, KEY, MODELS, completion, startServer, tempDir, writeDataset } from './fixtures.mjs';

const ANSWER = JSON.stringify(EXPECTED);
const reply = (extra = {}) => ({ text: ANSWER, usage: { inputTokens: 1000, outputTokens: 200, reasoningTokens: 0 }, costUsd: 0.001, provider: 'x', finishReason: 'stop', ...extra });
const fake = (complete, paid = true) => ({ name: 'fake', paid, needsKey: false, complete });

async function setup(t, { models = [], ids = ['task-a', 'task-b'], ...settings } = {}) {
  const root = await tempDir(t);
  const dataset = await loadDataset(await writeDataset(path.join(root, 'data'), Object.fromEntries(ids.map((id) => [id, {}]))));
  const config = buildConfig({
    name: 'job', adapter: 'fake', dataset, prompt: { path: 'p.txt', hash: 'h', text: 'x'.repeat(400) }, models: selectModels(models, MODELS), root,
    attempts: 2, concurrency: 2, retries: 2, maxTokens: 1000, timeoutMs: 1000, jsonMode: false, maxCostUsd: 1, ...settings,
  });
  const events = [];
  const jobsDir = path.join(root, 'jobs');
  const run = (adapter, extra = {}) => runJob({ config, dataset, adapter, jobsDir, onEvent: (e) => events.push(e), backoff: { baseMs: 1, maxMs: 2 }, ...extra });
  return { config, dataset, run, events, dir: path.join(jobsDir, 'job'), root };
}

async function allText(dir) {
  const files = await readdir(dir, { recursive: true, withFileTypes: true });
  return (await Promise.all(files.filter((f) => f.isFile()).map((f) => readFile(path.join(f.parentPath ?? f.path, f.name), 'utf8')))).join('\n');
}

test('trials go attempt by attempt, task by task, model by model', async (t) => {
  const { config } = await setup(t);
  assert.deepEqual(planTrials(config).slice(0, 5).map((x) => x.trialId), [
    'task-a__acme-fast__1', 'task-a__acme-smart-low__1', 'task-b__acme-fast__1', 'task-b__acme-smart-low__1', 'task-a__acme-fast__2',
  ]);
});

test('a finished job holds its config, every trial, a summary and a report', async (t) => {
  const { run, dir, config } = await setup(t);
  const outcome = await run(createOracle());
  assert.deepEqual([outcome.status, outcome.done, outcome.remaining], ['completed', 8, 0]);
  const { trials, config: saved } = await loadJob(dir);
  assert.deepEqual(saved, config);
  assert.equal(saved.dataset.path, 'data');
  assert.ok(trials.every((x) => x.status === 'completed' && x.score.accuracy === 1 && x.score.billExact));
  assert.equal(await readFile(path.join(dir, 'task-a__acme-fast__1/response.txt'), 'utf8'), ANSWER);
  assert.equal(JSON.parse(await readFile(path.join(dir, 'result.json'), 'utf8')).models.length, 2);
  assert.match(await readFile(path.join(dir, 'report.md'), 'utf8'), /acme\/fast/);
  assert.ok(!(await readdir(dir, { recursive: true })).some((f) => /\.tmp$|\.lock$/.test(f)));
});

test('never runs more trials at once than asked, and refills one by one', async (t) => {
  const { run } = await setup(t, { concurrency: 3 });
  let now = 0;
  let most = 0;
  await run(fake(async () => {
    now += 1;
    most = Math.max(most, now);
    await new Promise((r) => { setTimeout(r, 3); });
    now -= 1;
    return reply();
  }));
  assert.equal(most, 3);
});

test('the mock is repeatable, and tells models apart', async (t) => {
  const { dataset, config } = await setup(t);
  const [task] = dataset.tasks;
  const ask = (model, attempt) => createMock({ sleepScale: 0 }).complete({ model, task, attempt });
  assert.deepEqual(await ask(config.models[0], 1), await ask(config.models[0], 1));
  assert.notDeepEqual(await ask(config.models[0], 1), await ask(config.models[0], 2));
  assert.notEqual((await ask(config.models[0], 1)).latencyMs, (await ask(config.models[1], 1)).latencyMs);
  assert.deepEqual(task.expected, EXPECTED);
});

test('unusable replies fail the trial with the right kind, score zero and keep their cost', async (t) => {
  const cases = { empty: { text: ' ' }, unparseable: { text: 'no idea' }, truncated: { text: '{"items": [', finishReason: 'length' } };
  for (const [kind, extra] of Object.entries(cases)) {
    const { run, dir } = await setup(t, { attempts: 1, ids: ['task-a'], models: ['acme/fast'] });
    await run(fake(async () => reply(extra)));
    const [trial] = (await loadJob(dir)).trials;
    assert.deepEqual([trial.status, trial.error.kind, trial.score.accuracy, trial.costUsd, trial.requests], ['error', kind, 0, 0.001, 1]);
  }
});

test('cost is taken from the provider, else worked out from the price list, else unknown', async (t) => {
  const { run, dir } = await setup(t, { attempts: 1, ids: ['task-a'], models: ['acme/fast', 'acme/smart', 'new/one'] });
  await run(fake(async ({ model }) => reply({ costUsd: model.id === 'acme/fast' ? 0.5e-3 : null })));
  const { trials } = await loadJob(dir);
  assert.deepEqual(trials.map((x) => [x.costUsd, x.costSource]), [[0.0005, 'reported'], [0.006, 'priced'], [null, null]]);
});

test('retries a 429 after the pause it asks for, and times only the last request', async (t) => {
  const server = await startServer(t, (_, n) => (n === 1 ? { status: 429, headers: { 'retry-after': '0.3' }, json: { error: { message: 'Slow down' } } } : { json: completion() }));
  const { run, dir, events } = await setup(t, { attempts: 1, ids: ['task-a'], models: ['acme/fast'] });
  const started = Date.now();
  await run(createOpenRouter({ apiKey: KEY, baseUrl: server.baseUrl }));
  assert.ok(Date.now() - started >= 295);
  const [trial] = (await loadJob(dir)).trials;
  assert.deepEqual([trial.status, trial.requests, trial.costUsd, trial.costSource, trial.provider], ['completed', 2, 0.0042, 'reported', 'Acme Cloud']);
  assert.ok(trial.latencyMs < 250, `latency ${trial.latencyMs} includes the pause`);
  assert.equal(events.filter((e) => e.type === 'retry')[0].delayMs, 300);
});

test('gives up after the retries, at once on a 400, and when asked to wait for hours', async (t) => {
  const failing = async (details) => {
    const { run, dir } = await setup(t, { attempts: 1, ids: ['task-a'], models: ['acme/fast'] });
    const outcome = await run(fake(async () => { throw new AdapterError({ message: 'No', ...details }); }));
    assert.equal(outcome.status, 'completed');
    const [trial] = (await loadJob(dir)).trials;
    return [trial.error.kind, trial.error.httpStatus, trial.requests, trial.score.accuracy];
  };
  assert.deepEqual(await failing({ kind: 'network', retryable: true }), ['network', undefined, 3, 0]);
  assert.deepEqual(await failing({ kind: 'http', httpStatus: 400 }), ['http', 400, 1, 0]);
  assert.deepEqual(await failing({ kind: 'http', httpStatus: 429, retryable: true, retryAfterMs: 3.6e6 }), ['http', 429, 1, 0]);
});

test('a refused key stops the job at once, saves no trial and no key, and resume finishes it', async (t) => {
  let accept = false;
  const server = await startServer(t, () => (accept ? { json: completion() } : { status: 401, json: { error: { code: 401, message: `Bad key ${KEY}` } } }));
  const { run, dir } = await setup(t);
  const adapter = createOpenRouter({ apiKey: KEY, baseUrl: server.baseUrl });
  const outcome = await run(adapter);
  assert.deepEqual([outcome.status, outcome.reason, outcome.done], ['stopped', 'fatal', 0]);
  assert.match(outcome.message, /did not accept the API key/);
  assert.ok(server.requests.length <= 2, 'only what was already running may be sent');
  assert.equal((await loadJob(dir)).trials.length, 0);
  accept = true;
  assert.equal((await run(adapter, { resume: true })).status, 'completed');
  assert.doesNotMatch(outcome.message + await allText(dir), /test0123|Bearer/);
});

test('resume runs only what is missing, a cut-off result included', async (t) => {
  const { run, dir } = await setup(t, { concurrency: 1 });
  const stopper = new AbortController();
  let calls = 0;
  const first = await run(fake(async () => {
    calls += 1;
    if (calls === 4) {
      stopper.abort();
      throw new AdapterError({ kind: 'aborted', message: 'Interrupted' });
    }
    return reply();
  }), { signal: stopper.signal });
  assert.deepEqual([first.status, first.done, first.remaining], ['interrupted', 3, 5]);
  await writeFile(path.join(dir, 'task-a__acme-fast__1/result.json'), '{"status":"comp');
  const seen = [];
  const second = await run(fake(async ({ task, model, attempt }) => { seen.push(`${task.id} ${model.id} ${attempt}`); return reply(); }), { resume: true });
  assert.deepEqual([second.status, second.done], ['completed', 8]);
  assert.equal(seen.length, 6);
  assert.equal(seen[0], 'task-a acme/fast 1');
  assert.ok(!seen.includes('task-b acme/fast 1'));
});

test('errors run again only when asked, and what they cost still counts', async (t) => {
  const { run, dir } = await setup(t, { attempts: 1, models: ['acme/fast'] });
  await run(fake(async ({ task }) => reply(task.id === 'task-a' ? { text: 'oops' } : {})));
  assert.equal(pendingTrials(await loadJob(dir)).length, 0);
  assert.equal(pendingTrials(await loadJob(dir), { retryErrors: true }).length, 1);
  const outcome = await run(fake(async () => reply()), { resume: true, retryErrors: true });
  assert.ok(Math.abs(outcome.spentUsd - 0.003) < 1e-12);
  const { trials } = await loadJob(dir);
  assert.deepEqual(trials.map((x) => [x.status, x.costUsd, x.previousCostUsd]), [['completed', 0.001, 0.001], ['completed', 0.001, undefined]]);
});

test('stops before the cap could be passed, and a higher cap finishes the job', async (t) => {
  // The worst case of one acme/fast request here is $0.0151.
  const { run, dir, config } = await setup(t, { attempts: 5, models: ['acme/fast'], maxCostUsd: 0.05, concurrency: 4 });
  const adapter = fake(async () => reply({ costUsd: 0.01 }));
  const first = await run(adapter);
  assert.deepEqual([first.status, first.reason, first.done], ['stopped', 'budget', 4]);
  assert.ok(first.spentUsd <= 0.05);
  assert.match(first.message, /cap of \$0\.05/);
  assert.equal((await run(adapter, { resume: true })).done, 4);
  const last = await run(adapter, { resume: true, config: { ...config, maxCostUsd: 1 } });
  assert.deepEqual([last.status, last.done], ['completed', 10]);
  assert.equal((await loadJob(dir)).config.maxCostUsd, 1);
});

test('a timed-out request may be billed, so it uses up budget', async (t) => {
  const { run } = await setup(t, { attempts: 5, models: ['acme/fast'], maxCostUsd: 0.065, retries: 0 });
  let calls = 0;
  const outcome = await run(fake(async () => { calls += 1; throw new AdapterError({ kind: 'timeout', message: 'Slow', retryable: true }); }));
  assert.equal(calls, 4);
  assert.equal(outcome.reason, 'budget');
  assert.equal(outcome.spentUsd, 0);
});

test('a resumed job still counts the timeouts of the trial it stopped in', async (t) => {
  // One request may cost $0.0151: a retry does not fit under the cap, and after a resume not even a first try does.
  const { run, dir, config } = await setup(t, { attempts: 1, models: ['acme/fast'], maxCostUsd: 0.02, retries: 2, concurrency: 1 });
  let calls = 0;
  const slow = fake(async () => { calls += 1; throw new AdapterError({ kind: 'timeout', message: 'Slow', retryable: true }); });
  assert.deepEqual([(await run(slow)).reason, calls], ['budget', 1]);
  const again = await run(slow, { resume: true });
  assert.deepEqual([again.reason, calls], ['budget', 1]);
  assert.ok(Math.abs(again.uncertainUsd - 0.0151) < 1e-12);

  const done = await run(fake(async () => reply({ costUsd: 0.001 })), { resume: true, config: { ...config, maxCostUsd: 1 } });
  assert.equal(done.status, 'completed');
  const job = await loadJob(dir);
  assert.equal(job.unfinished.size, 0);
  assert.equal(job.trials.reduce((sum, trial) => sum + (trial.timedOutRequests ?? 0), 0), 1);
});

test('a free adapter ignores the cap', async (t) => {
  const { run } = await setup(t, { maxCostUsd: 0 });
  assert.equal((await run(createMock({ sleepScale: 0 }))).status, 'completed');
});

test('refuses to overwrite a job, to mix receipts, or to run a job twice at once', async (t) => {
  const { run, dataset, dir } = await setup(t);
  await run(createOracle());
  await assert.rejects(run(createOracle()), /already exists/);
  await assert.rejects(run(createOracle(), { resume: true, dataset: { ...dataset, digest: 'other' } }), /have changed/);
  await writeFile(path.join(dir, 'job.lock'), String(process.ppid));
  await assert.rejects(run(createOracle(), { resume: true }), /Another process/);
  await writeFile(path.join(dir, 'job.lock'), '99999999');
  await run(createOracle(), { resume: true });
  assert.ok(!existsSync(path.join(dir, 'job.lock')));
});

test('a bug in an adapter surfaces, and leaves the finished trials in place', async (t) => {
  const { run, dir } = await setup(t, { concurrency: 1 });
  let calls = 0;
  await assert.rejects(run(fake(async () => { calls += 1; if (calls > 2) throw new TypeError('broken'); return reply(); })), /broken/);
  assert.equal(calls, 3);
  assert.equal((await loadJob(dir)).trials.length, 2);
});

test('job names are plain folder names', async (t) => {
  assert.match(defaultJobName(new Date(2026, 0, 2, 3, 4, 5)), /^2026-01-02__03-04-05$/);
  for (const name of ['../x', 'a/b', '.hidden', '']) await assert.rejects(setup(t, { name }), /can't be a job name/);
});

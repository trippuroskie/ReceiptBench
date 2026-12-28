import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { UsageError } from './args.mjs';
import { priceTokens, worstCaseUsd } from './estimate.mjs';
import { modelSlugs } from './models.mjs';
import { portablePath } from './prompt.mjs';

const SCHEMA_VERSION = 1;
// A provider that asks for a longer pause than this (a daily limit, say) won't recover within the run.
const MAX_RETRY_AFTER_MS = 120_000;
const DEFAULT_BACKOFF = { baseMs: 1000, maxMs: 30_000 };

/**
 * @typedef {{parseExtraction:Function, scoreExtraction:Function, zeroScore:Function, summariseJob:Function, renderReport:Function}} Scoring
 * @typedef {{trialId:string, task:import('./dataset.mjs').Task, taskId:string, attempt:number, model:import('./models.mjs').Model}} Trial
 * @typedef {{status:'completed'|'stopped'|'interrupted', reason:'budget'|'fatal'|'interrupted'|null, message:string|null,
 *   dir:string, total:number, done:number, remaining:number, spentUsd:number, uncertainUsd:number}} Outcome
 */

/** @returns {Promise<Scoring>} */
export async function loadScoring() {
  const [parse, score, report] = await Promise.all([import('./parse.mjs'), import('./score.mjs'), import('./report.mjs')]);
  return { ...parse, ...score, ...report };
}

export async function writeAtomic(file, content) {
  const temp = `${file}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFile(temp, content);
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

const writeJson = (file, value) => writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`);

/** `2026-01-31__14-05-09`, in local time. */
export function defaultJobName(date = new Date()) {
  const two = (n) => String(n).padStart(2, '0');
  const day = [date.getFullYear(), two(date.getMonth() + 1), two(date.getDate())].join('-');
  return `${day}__${[date.getHours(), date.getMinutes(), date.getSeconds()].map(two).join('-')}`;
}

export function buildConfig({ name, adapter, dataset, prompt, models, root, now = new Date(), ...settings }) {
  if (!/^[\w][\w.@+-]*$/.test(name)) {
    throw new UsageError(`"${name}" can't be a job name`, 'Use letters, digits, dots, dashes and underscores');
  }
  const { attempts, concurrency, retries, maxTokens, timeoutMs, jsonMode, maxCostUsd } = settings;
  return {
    schemaVersion: SCHEMA_VERSION,
    name,
    createdAt: now.toISOString(),
    adapter,
    dataset: { name: dataset.name, version: dataset.version, path: portablePath(dataset.path, root), digest: dataset.digest },
    prompt: { path: prompt.path, hash: prompt.hash, text: prompt.text },
    models,
    attempts, concurrency, retries, maxTokens, timeoutMs, jsonMode, maxCostUsd,
    taskIds: dataset.tasks.map((task) => task.id),
  };
}

/** Attempt, then task, then model: every model is spread evenly over the run, so a slow hour hits them all alike. */
export function planTrials(config) {
  const slugs = modelSlugs(config.models);
  const trials = [];
  for (let attempt = 1; attempt <= config.attempts; attempt += 1) {
    for (const taskId of config.taskIds) {
      for (const model of config.models) {
        trials.push({ trialId: `${taskId}__${slugs.get(model.label)}__${attempt}`, taskId, attempt, model });
      }
    }
  }
  return trials;
}

/** A trial's result, or null when it is missing or was cut off. */
async function readResult(dir, trialId) {
  try {
    const result = JSON.parse(await readFile(path.join(dir, trialId, 'result.json'), 'utf8'));
    return ['completed', 'error'].includes(result?.status) && result.trialId === trialId ? result : null;
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

const UNFINISHED = 'unfinished.json';

/** Requests of an unfinished trial that may still be billed, so that a resumed job keeps counting them. */
async function readUnfinished(dir, trialId) {
  try {
    const { timedOutRequests } = JSON.parse(await readFile(path.join(dir, trialId, UNFINISHED), 'utf8'));
    return Number.isInteger(timedOutRequests) && timedOutRequests > 0 ? timedOutRequests : 0;
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return 0;
    throw error;
  }
}

/** @returns {Promise<{dir:string, config:object, trials:object[], unfinished:Map<string, number>}>} */
export async function loadJob(dir) {
  let config;
  try {
    config = JSON.parse(await readFile(path.join(dir, 'config.json'), 'utf8'));
  } catch (error) {
    throw new Error(`${dir} is not a readable job: ${error.code === 'ENOENT' ? 'it has no config.json' : error.message}`);
  }
  if (config.schemaVersion !== SCHEMA_VERSION) throw new Error(`${dir} was saved in format ${config.schemaVersion}; this version reads ${SCHEMA_VERSION}`);
  const trials = [];
  const unfinished = new Map();
  for (const { trialId } of planTrials(config)) {
    const result = await readResult(dir, trialId);
    if (result) trials.push(result);
    const requests = await readUnfinished(dir, trialId);
    if (requests) unfinished.set(trialId, requests);
  }
  return { dir, config, trials, unfinished };
}

/** Trials a resume would run. */
export function pendingTrials(job, { retryErrors = false } = {}) {
  const finished = new Set(job.trials.filter((t) => !(retryErrors && t.status === 'error')).map((t) => t.trialId));
  return planTrials(job.config).filter((t) => !finished.has(t.trialId));
}

/** Known spending of a job, with earlier runs of a repeated trial. */
export const spentOn = (trials) => trials.reduce((sum, t) => sum + (t.costUsd ?? 0) + (t.previousCostUsd ?? 0), 0);

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** Two processes on one job would pay for the same trials twice. */
async function lockJob(dir) {
  const file = path.join(dir, 'job.lock');
  for (let tries = 0; tries < 2; tries += 1) {
    try {
      const handle = await open(file, 'wx');
      await handle.writeFile(String(process.pid));
      await handle.close();
      return () => rm(file, { force: true });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const pid = Number(await readFile(file, 'utf8').catch(() => ''));
      if (pid > 0 && isAlive(pid)) throw new Error(`Another process (${pid}) is running this job. If that is wrong, delete ${file}`);
      await rm(file, { force: true });
    }
  }
  throw new Error(`Can't lock ${dir}`);
}

/**
 * Keeps known spending plus the worst case of what is running under the cap.
 * A paid request that timed out may still be billed, so its worst case stays counted.
 */
function createBudget({ config, paid, trials, unfinished }) {
  const cap = paid && Number.isFinite(config.maxCostUsd) ? config.maxCostUsd : Infinity;
  const worst = (model) => worstCaseUsd(model, { prompt: config.prompt.text, maxTokens: config.maxTokens });
  const dearest = new Map();
  let spent = 0;
  let uncertain = 0;
  let reserved = 0;
  const note = (model, cost) => { if (cost) dearest.set(model.label, Math.max(dearest.get(model.label) ?? 0, cost)); };
  // Without a listed price, the dearest reply seen so far is the best guess.
  const reserveFor = (model) => worst(model) ?? dearest.get(model.label) ?? 0;
  if (paid) {
    spent = spentOn(trials);
    for (const t of trials) {
      note(t.model, t.costUsd);
      const model = config.models.find((m) => m.label === t.model.label);
      uncertain += (t.timedOutRequests ?? 0) * reserveFor(model);
    }
    for (const { trialId, model } of planTrials(config)) uncertain += (unfinished.get(trialId) ?? 0) * reserveFor(model);
  }
  return {
    get spent() { return spent; },
    get uncertain() { return uncertain; },
    fits: (model, alreadyReserved = 0) => spent + uncertain + reserved - alreadyReserved + reserveFor(model) <= cap + 1e-12,
    reserve(model) {
      const held = reserveFor(model);
      reserved += held;
      return { held, release: () => { reserved -= held; } };
    },
    add(model, cost) { if (paid && cost) { spent += cost; note(model, cost); } },
    timedOut(model) { if (paid) uncertain += reserveFor(model); },
  };
}

const backoffMs = (retry, { baseMs, maxMs }, random) => Math.min(maxMs, baseMs * 2 ** retry) * (0.5 + random() / 2);

const usd = (value) => `$${value.toFixed(value < 1 ? 4 : 2)}`;

/**
 * Runs what is left of a job. A new job and a resumed one differ only in what is already on disk.
 *
 * @param {{config:object, dataset:import('./dataset.mjs').Dataset, models?:object[], adapter:object, jobsDir:string,
 *   onEvent?:(event:object)=>void, signal?:AbortSignal, resume?:boolean, retryErrors?:boolean, scoring?:Scoring,
 *   backoff?:{baseMs:number, maxMs:number}, random?:()=>number}} opts
 * @returns {Promise<Outcome>}
 */
export async function runJob({
  config: given, dataset, models = given.models, adapter, jobsDir, onEvent = () => {}, signal,
  resume = false, retryErrors = false, scoring, backoff = DEFAULT_BACKOFF, random = Math.random,
}) {
  const config = { ...given, models };
  const dir = path.join(jobsDir, config.name);
  const { parseExtraction, scoreExtraction, zeroScore, summariseJob, renderReport } = scoring ?? await loadScoring();
  if (dataset.digest !== config.dataset.digest) {
    throw new Error('The receipts or expected answers have changed since this job started, so new results would not be comparable. Start a new job.');
  }
  if (!resume) {
    if (existsSync(dir)) throw new UsageError(`Job "${config.name}" already exists`, `Continue it with "resume ${config.name}", or pick another --job-name`);
    await mkdir(dir, { recursive: true });
  }
  const unlock = await lockJob(dir);
  try {
    await writeJson(path.join(dir, 'config.json'), config);
    const before = await loadJob(dir);
    const tasks = new Map(dataset.tasks.map((task) => [task.id, task]));
    const queue = pendingTrials(before, { retryErrors }).map((t) => ({ ...t, task: tasks.get(t.taskId) }));
    const earlier = new Map(before.trials.map((t) => [t.trialId, t]));
    const total = planTrials(config).length;
    const budget = createBudget({ config, paid: adapter.paid, trials: before.trials, unfinished: before.unfinished });
    let done = total - queue.length;
    let stop = null;
    let crash = null;
    const halt = new AbortController();
    const stopWith = (reason, message) => {
      if (stop) return;
      stop = { reason, message };
      halt.abort();
      onEvent({ type: 'stop', reason, message });
    };
    const budgetMessage = () => {
      const maybe = budget.uncertain ? `, plus up to ${usd(budget.uncertain)} for requests that timed out` : '';
      return `The next trial could pass the cap of ${usd(config.maxCostUsd)} (spent so far: ${usd(budget.spent)}${maybe})`;
    };
    const interrupted = () => stopWith('interrupted', 'Interrupted');
    if (signal?.aborted) interrupted();
    signal?.addEventListener('abort', interrupted, { once: true });

    /** One request after another until one answers, or `unfinished` when the job stops first. */
    async function request(trial, image, reservation) {
      const { model, task, attempt } = trial;
      let timedOutRequests = 0;
      for (let requests = 1; ; requests += 1) {
        const startedAt = new Date().toISOString();
        const started = performance.now();
        try {
          const reply = await adapter.complete({
            model, prompt: config.prompt.text, image, task, attempt, signal,
            maxTokens: config.maxTokens, timeoutMs: config.timeoutMs, jsonMode: config.jsonMode,
          });
          return { reply, startedAt, latencyMs: reply.latencyMs ?? performance.now() - started, requests, timedOutRequests };
        } catch (error) {
          const latencyMs = performance.now() - started;
          // The provider may have finished, and billed, a request that was cut off here.
          if (signal?.aborted) {
            budget.timedOut(model);
            return { unfinished: true, timedOutRequests: timedOutRequests + 1 };
          }
          if (error.name !== 'AdapterError') throw error;
          if (error.kind === 'timeout') {
            timedOutRequests += 1;
            budget.timedOut(model);
          }
          if (error.fatal) {
            stopWith('fatal', error.message);
            return { unfinished: true, timedOutRequests };
          }
          const tooLong = (error.retryAfterMs ?? 0) > MAX_RETRY_AFTER_MS;
          if (!error.retryable || tooLong || requests > config.retries) return { error, startedAt, latencyMs, requests, timedOutRequests };
          if (stop) return { unfinished: true, timedOutRequests };
          if (!budget.fits(model, reservation.held)) {
            stopWith('budget', budgetMessage());
            return { unfinished: true, timedOutRequests };
          }
          const delayMs = Math.max(error.retryAfterMs ?? 0, backoffMs(requests - 1, backoff, random));
          onEvent({ type: 'retry', trialId: trial.trialId, model, delayMs, message: error.message });
          try {
            await sleep(delayMs, undefined, { signal: halt.signal });
          } catch {
            return { unfinished: true, timedOutRequests };
          }
        }
      }
    }

    function judge(trial, { reply, error }) {
      const { expected } = trial.task;
      if (error) {
        const details = { kind: error.kind, message: error.message, ...(error.httpStatus && { httpStatus: error.httpStatus }) };
        return { status: 'error', error: details, score: zeroScore(expected), extraction: null };
      }
      const parsed = reply.text.trim() ? parseExtraction(reply.text) : { ok: false, error: 'The reply was empty' };
      if (parsed.ok) return { status: 'completed', error: null, score: scoreExtraction(parsed.extraction, expected), extraction: parsed.extraction };
      const cutOff = reply.finishReason === 'length';
      const kind = cutOff ? 'truncated' : reply.text.trim() ? 'unparseable' : 'empty';
      const message = cutOff ? `The reply ran into the limit of ${config.maxTokens} tokens` : parsed.error ?? 'The reply had no usable JSON';
      return { status: 'error', error: { kind, message }, score: zeroScore(expected), extraction: null };
    }

    async function runTrial(trial) {
      const { task, model, attempt, trialId } = trial;
      const reservation = budget.reserve(model);
      let outcome;
      try {
        const image = { base64: (await readFile(task.imagePath)).toString('base64'), mimeType: task.mimeType };
        outcome = await request(trial, image, reservation);
      } finally {
        reservation.release();
      }
      const trialDir = path.join(dir, trialId);
      const carried = before.unfinished.get(trialId) ?? 0;
      if (outcome.unfinished) {
        if (!adapter.paid || !outcome.timedOutRequests) return;
        await mkdir(trialDir, { recursive: true });
        await writeJson(path.join(trialDir, UNFINISHED), { timedOutRequests: carried + outcome.timedOutRequests });
        return;
      }
      const { reply } = outcome;
      const usage = reply?.usage ?? null;
      const priced = usage ? priceTokens(model, usage.inputTokens, usage.outputTokens) : null;
      const costUsd = reply ? reply.costUsd ?? priced : null;
      budget.add(model, costUsd);
      await mkdir(trialDir, { recursive: true });
      // The text goes first: result.json is what marks a trial as finished.
      if (reply) await writeAtomic(path.join(trialDir, 'response.txt'), reply.text);
      else await rm(path.join(trialDir, 'response.txt'), { force: true });
      const old = earlier.get(trialId);
      const previousCostUsd = (old?.costUsd ?? 0) + (old?.previousCostUsd ?? 0);
      const timedOutRequests = outcome.timedOutRequests + carried + (old?.timedOutRequests ?? 0);
      const result = {
        schemaVersion: SCHEMA_VERSION, trialId, taskId: task.id, attempt,
        model: { id: model.id, effort: model.effort, label: model.label, name: model.name },
        ...judge(trial, outcome),
        startedAt: outcome.startedAt,
        latencyMs: Math.round(outcome.latencyMs),
        requests: outcome.requests,
        usage,
        costUsd,
        costSource: costUsd === null ? null : reply.costUsd != null ? 'reported' : 'priced',
        ...(previousCostUsd && { previousCostUsd }),
        ...(timedOutRequests && { timedOutRequests }),
        provider: reply?.provider ?? null,
        finishReason: reply?.finishReason ?? null,
      };
      await writeJson(path.join(trialDir, 'result.json'), result);
      await rm(path.join(trialDir, UNFINISHED), { force: true });
      done += 1;
      onEvent({ type: 'trial', result, done, total, spentUsd: budget.spent });
    }

    onEvent({ type: 'start', total, remaining: queue.length, dir });
    const running = new Set();
    while (true) {
      while (!stop && queue.length && running.size < config.concurrency) {
        if (!budget.fits(queue[0].model)) {
          // What is running usually costs far less than its worst case, so wait for the real figure first.
          if (!running.size) stopWith('budget', budgetMessage());
          break;
        }
        const promise = runTrial(queue.shift())
          .catch((error) => {
            crash ??= error;
            stopWith('crash', error.message);
          })
          .finally(() => running.delete(promise));
        running.add(promise);
      }
      if (!running.size) break;
      await Promise.race(running);
    }
    signal?.removeEventListener('abort', interrupted);
    if (crash) throw crash;

    const job = await loadJob(dir);
    if (job.trials.length) {
      const summary = summariseJob(job);
      await writeJson(path.join(dir, 'result.json'), summary);
      await writeAtomic(path.join(dir, 'report.md'), renderReport(summary, 'md'));
    }
    const remaining = total - job.trials.length;
    // An interrupt that lands after the last trial changes nothing.
    const early = remaining > 0 ? stop : null;
    return {
      status: !early ? 'completed' : early.reason === 'interrupted' ? 'interrupted' : 'stopped',
      reason: early?.reason ?? null,
      message: early?.message ?? null,
      dir, total, done: job.trials.length, remaining, spentUsd: budget.spent, uncertainUsd: budget.uncertain,
    };
  } finally {
    await unlock();
  }
}

#!/usr/bin/env node
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { UsageError, helpText, parseCommandLine } from './lib/args.mjs';
import { checkModel, fetchCatalog } from './lib/catalog.mjs';
import { checkDataset, loadDataset, matchesAny, resolveDatasetPath } from './lib/dataset.mjs';
import { getApiKey } from './lib/env.mjs';
import { estimateCost } from './lib/estimate.mjs';
import { loadModelsConfig, selectModels } from './lib/models.mjs';
import { loadPrompt } from './lib/prompt.mjs';
import { buildConfig, defaultJobName, loadJob, loadScoring, pendingTrials, runJob, spentOn } from './lib/runner.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXIT = { ok: 0, failure: 1, usage: 2, stopped: 3, interrupted: 130 };
const PAID = new Set(['openrouter']);

const usd = (value) => (value === null ? 'unknown' : `$${value.toFixed(value !== 0 && value < 0.1 ? 4 : 2)}`);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Aligned plain-text columns; numbers in `right` columns are right-aligned. */
function columns(rows, right = []) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => String(row[i]).length)));
  return rows.map((row) => row.map((cell, i) => (right.includes(i) ? String(cell).padStart(widths[i]) : String(cell).padEnd(widths[i]))).join('  ').trimEnd()).join('\n');
}

/**
 * @typedef {{stdin:any, stdout:any, stderr:any, env:Record<string,string|undefined>, cwd:string, root:string,
 *   adapterOptions:object, runOptions:object}} Io adapterOptions and runOptions let tests use a local server and short waits
 */

async function makeAdapter(name, io) {
  const { createAdapter } = await import(`./lib/adapters/${name}.mjs`);
  if (!PAID.has(name)) return createAdapter(io.adapterOptions);
  const apiKey = getApiKey({ env: io.env, cwd: io.root });
  if (!apiKey) throw new UsageError('No OpenRouter key found', 'Put OPENROUTER_API_KEY in .env.local, or try it for free with --adapter mock');
  return createAdapter({ ...io.adapterOptions, apiKey });
}

function planText({ config, estimate, spent = 0 }) {
  const rows = [
    ['Model', 'Trials', 'Likely', 'At most'],
    ...estimate.models.map((m) => [m.label, m.trials, usd(m.likelyUsd), usd(m.maxUsd)]),
    ['Total', estimate.total.trials, usd(estimate.total.likelyUsd), usd(estimate.total.maxUsd)],
  ];
  const paid = PAID.has(config.adapter);
  const lines = [
    `Job ${config.name}: ${plural(config.taskIds.length, 'receipt')} x ${plural(config.models.length, 'model')} x ${plural(config.attempts, 'attempt')}, adapter ${config.adapter}`,
    '', columns(rows, [1, 2, 3]), '',
  ];
  if (!paid) return [...lines.slice(0, 1), `${plural(estimate.total.trials, 'trial')} to run, free.`, ''].join('\n');
  if (spent) lines.push(`Already spent: ${usd(spent)}.`);
  lines.push(`Cap: ${usd(config.maxCostUsd)}. The job stops before it would pass that, and can be resumed.`);
  if (estimate.unknown.length) lines.push(`No price is known for ${estimate.unknown.join(', ')}, so the cap only counts what their replies turn out to cost.`);
  return [...lines, ''].join('\n');
}

/** @returns {Promise<boolean>} */
function ask(question, io) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: io.stdin, output: io.stderr });
    let answer = '';
    rl.on('SIGINT', () => rl.close());
    rl.on('close', () => resolve(/^y(es)?$/i.test(answer.trim())));
    rl.question(question, (line) => { answer = line; rl.close(); });
  });
}

/** Without a terminal nobody can say yes, so say so before anything else is checked. */
function requireConfirmable(adapterName, yes, io) {
  if (PAID.has(adapterName) && !yes && !io.stdin.isTTY) {
    throw new UsageError('This run costs money and there is no terminal to confirm it in', 'Add --yes to go ahead, or use "run --dry-run" to only see a plan');
  }
}

/** @returns {Promise<boolean>} whether to go on */
async function confirm(adapterName, yes, io) {
  if (!PAID.has(adapterName) || yes) return true;
  if (await ask('Run it? [y/N] ', io)) return true;
  io.stderr.write('Nothing was run.\n');
  return false;
}

function progress(io) {
  return (event) => {
    const say = (line) => io.stderr.write(`${line}\n`);
    if (event.type === 'retry') say(`  retry in ${(event.delayMs / 1000).toFixed(1)}s: ${event.trialId}: ${event.message}`);
    if (event.type === 'stop' && event.reason !== 'crash') say('Stopping: waiting for the trials that are still running.');
    if (event.type !== 'trial') return;
    const { result: r, done, total } = event;
    const count = `[${String(done).padStart(String(total).length)}/${total}]`;
    const outcome = r.status === 'error' ? `failed (${r.error.kind}): ${r.error.message}` : `${(r.score.accuracy * 100).toFixed(1)}%${r.score.billExact ? ' exact' : ''}`;
    const cost = r.costUsd === null ? '' : `, $${r.costUsd.toFixed(5)}`;
    say(`${count} ${r.model.label}  ${r.taskId} #${r.attempt}  ${outcome}, ${(r.latencyMs / 1000).toFixed(1)}s${cost}`);
  };
}

/** Ctrl-C stops cleanly; a second one quits at once. */
function onInterrupt() {
  const controller = new AbortController();
  const handler = () => {
    if (controller.signal.aborted) process.exit(EXIT.interrupted);
    controller.abort();
  };
  process.on('SIGINT', handler);
  process.on('SIGTERM', handler);
  return { signal: controller.signal, release: () => { process.off('SIGINT', handler); process.off('SIGTERM', handler); } };
}

async function execute(opts, sort, io) {
  const interrupt = onInterrupt();
  let outcome;
  try {
    outcome = await runJob({ ...io.runOptions, ...opts, onEvent: progress(io), signal: interrupt.signal });
  } finally {
    interrupt.release();
  }
  const job = await loadJob(outcome.dir);
  if (job.trials.length) io.stdout.write(`\n${await renderJob(job, { sort, format: 'table' })}`);
  const shown = path.relative(io.cwd, outcome.dir) || '.';
  const folder = shown.startsWith('..') ? outcome.dir : shown;
  if (outcome.status === 'completed') {
    io.stderr.write(`Saved in ${folder}\n`);
    return job.trials.every((t) => t.status === 'error') ? EXIT.failure : EXIT.ok;
  }
  const raise = outcome.reason === 'budget' ? ' --max-cost <higher cap>' : '';
  io.stderr.write(`${outcome.message}.\n${outcome.done} of ${outcome.total} trials are saved in ${folder}. Continue with: resume ${folder}${raise}\n`);
  return outcome.status === 'interrupted' ? EXIT.interrupted : EXIT.stopped;
}

async function renderJob(job, { sort, format }) {
  const { summariseJob, rankModels, renderReport } = await loadScoring();
  const summary = summariseJob(job);
  return renderReport(sort ? { ...summary, models: rankModels(summary.models, sort) } : summary, format);
}

async function resolveJob(nameOrPath, jobsDir, io) {
  const base = path.resolve(io.cwd, jobsDir);
  const found = [path.join(base, nameOrPath), path.resolve(io.cwd, nameOrPath)].find((dir) => existsSync(path.join(dir, 'config.json')));
  if (found) return found;
  const jobs = await readdir(base).catch(() => []);
  const saved = jobs.filter((name) => existsSync(path.join(base, name, 'config.json'))).sort().slice(-5);
  throw new UsageError(`No job "${nameOrPath}"`, saved.length ? `Latest jobs in ${jobsDir}: ${saved.join(', ')}` : `There are no jobs in ${jobsDir}`);
}

const commands = {
  async run(options, _, io) {
    const modelsFile = options.modelsFile ? path.resolve(io.cwd, options.modelsFile) : path.join(io.root, 'models.json');
    const models = selectModels(options.model, await loadModelsConfig(modelsFile));
    const prompt = await loadPrompt({ file: options.prompt, root: io.root, cwd: io.cwd });
    const dataset = await loadDataset(resolveDatasetPath(options.dataset, io), options);
    const jobsDir = path.resolve(io.cwd, options.jobsDir);
    const config = buildConfig({
      name: options.jobName ?? defaultJobName(),
      adapter: options.adapter, dataset, prompt, models, root: io.root,
      attempts: options.attempts, concurrency: options.concurrency, retries: options.retries,
      maxTokens: options.maxTokens, timeoutMs: Math.round(options.timeout * 1000), jsonMode: options.jsonMode, maxCostUsd: options.maxCost,
    });
    const estimate = estimateCost({ models, tasks: dataset.tasks, attempts: options.attempts, prompt: prompt.text, maxTokens: options.maxTokens });
    (options.dryRun ? io.stdout : io.stderr).write(`${planText({ config, estimate })}\n`);
    if (options.dryRun) return EXIT.ok;
    if (existsSync(path.join(jobsDir, config.name))) {
      throw new UsageError(`Job "${config.name}" already exists`, `Continue it with "resume ${config.name}", or pick another --job-name`);
    }
    requireConfirmable(options.adapter, options.yes, io);
    const adapter = await makeAdapter(options.adapter, io);
    if (!await confirm(options.adapter, options.yes, io)) return EXIT.usage;
    return execute({ config, dataset, adapter, jobsDir }, options.sort, io);
  },

  async resume(options, [name], io) {
    const dir = await resolveJob(name, options.jobsDir, io);
    const job = await loadJob(dir);
    // The folder may have been moved or renamed since; it is the folder that counts.
    const config = { ...job.config, name: path.basename(dir), ...(options.maxCost !== null && { maxCostUsd: options.maxCost }) };
    const pending = pendingTrials(job, options);
    if (!pending.length) {
      const failed = job.trials.filter((t) => t.status === 'error').length;
      io.stderr.write(`Nothing left to run.${failed ? ` ${plural(failed, 'trial')} ended in an error; run them again with --retry-errors.` : ''}\n`);
      io.stdout.write(`\n${await renderJob(job, { sort: options.sort, format: 'table' })}`);
      return EXIT.ok;
    }
    const dataset = await loadDataset(path.resolve(io.root, config.dataset.path), { taskIds: config.taskIds });
    const trialCounts = new Map();
    for (const { model } of pending) trialCounts.set(model.label, (trialCounts.get(model.label) ?? 0) + 1);
    const estimate = estimateCost({ models: config.models, trialCounts, tasks: 0, attempts: 0, prompt: config.prompt.text, maxTokens: config.maxTokens });
    io.stderr.write(`${planText({ config, estimate, spent: spentOn(job.trials) })}\n`);
    requireConfirmable(config.adapter, options.yes, io);
    const adapter = await makeAdapter(config.adapter, io);
    if (!await confirm(config.adapter, options.yes, io)) return EXIT.usage;
    return execute({ config, dataset, adapter, jobsDir: path.dirname(dir), resume: true, retryErrors: options.retryErrors }, options.sort, io);
  },

  async report(options, [name], io) {
    const job = await loadJob(await resolveJob(name, options.jobsDir, io));
    if (!job.trials.length) throw new Error('This job has no finished trials yet');
    const text = await renderJob(job, options);
    if (!options.out) io.stdout.write(text);
    else {
      const file = path.resolve(io.cwd, options.out);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, text);
      io.stderr.write(`Wrote ${options.out}\n`);
    }
    return EXIT.ok;
  },

  async show(options, [name], io) {
    const { renderTrialDetail } = await loadScoring();
    const job = await loadJob(await resolveJob(name, options.jobsDir, io));
    const wanted = options.model.map((m) => m.toLowerCase());
    const trials = job.trials.filter((t) => (!wanted.length || wanted.some((m) => t.model.label.toLowerCase().includes(m)))
      && (!options.task.length || matchesAny(t.taskId, options.task)));
    if (!trials.length) throw new UsageError('No finished trial matches', `Models: ${job.config.models.map((m) => m.label).join(', ')}. Receipts: ${job.config.taskIds.join(', ')}`);
    io.stdout.write(renderTrialDetail(trials));
    return EXIT.ok;
  },

  async compare(options, names, io) {
    const { summariseJob } = await loadScoring();
    const { compareJobs, renderComparison } = await import('./lib/compare.mjs');
    const summaries = [];
    for (const name of names) summaries.push(summariseJob(await loadJob(await resolveJob(name, options.jobsDir, io))));
    io.stdout.write(renderComparison(compareJobs(...summaries), options.format));
    return EXIT.ok;
  },

  async check(_, [name = 'starter'], io) {
    const dir = resolveDatasetPath(name, io);
    const { tasks, problems } = await checkDataset(dir, await loadScoring());
    for (const { task, message } of problems) io.stdout.write(`${task ?? 'dataset'}: ${message}\n`);
    io.stdout.write(problems.length ? `\n${plural(problems.length, 'problem')} in ${plural(tasks, 'task')}.\n` : `${plural(tasks, 'task')}, no problems.\n`);
    return problems.length ? EXIT.failure : EXIT.ok;
  },

  async models(options, _, io) {
    const file = options.modelsFile ? path.resolve(io.cwd, options.modelsFile) : path.join(io.root, 'models.json');
    const models = selectModels([], await loadModelsConfig(file));
    const price = (value) => (value === null ? '?' : `$${value}`);
    const rows = [['Model', 'Name', 'Effort', 'Input', 'Output'], ...models.map((m) => [m.id, m.name, m.effort ?? 'default', price(m.inputPrice), price(m.outputPrice)])];
    io.stdout.write(`${columns(rows, [3, 4])}\n\nPrices are USD per 1M tokens. Set another effort with -m <id>@<effort>, or @default for the provider's own.\n`);
    if (!options.check) return EXIT.ok;
    const catalog = await fetchCatalog({ baseUrl: io.adapterOptions.baseUrl });
    const problems = models.flatMap((m) => checkModel(m, catalog).map((problem) => `${m.id}: ${problem}`));
    io.stdout.write(problems.length ? `\n${problems.join('\n')}\n` : `\nAll ${models.length} are on OpenRouter, take images and match these prices.\n`);
    return problems.length ? EXIT.failure : EXIT.ok;
  },
};

/**
 * @param {string[]} argv
 * @param {Partial<Io>} [overrides]
 * @returns {Promise<number>} exit code
 */
export async function main(argv, overrides = {}) {
  const io = {
    stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, env: process.env, cwd: process.cwd(), root: ROOT,
    adapterOptions: {}, runOptions: {}, ...overrides,
  };
  try {
    const { command, help, options, positionals } = parseCommandLine(argv);
    if (help) {
      io.stdout.write(helpText(command));
      return EXIT.ok;
    }
    return await commands[command](options, positionals, io);
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr.write(`${error.message}.\n${error.hint ? `${error.hint}\n` : ''}`);
      return EXIT.usage;
    }
    io.stderr.write(`Error: ${error.message}\n`);
    if (io.env.DEBUG) io.stderr.write(`${error.stack}\n`);
    return EXIT.failure;
  }
}

// realpath, because an npm bin is a symlink to this file.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.on('error', (error) => { if (error.code === 'EPIPE') process.exit(EXIT.ok); });
  process.exitCode = await main(process.argv.slice(2));
}

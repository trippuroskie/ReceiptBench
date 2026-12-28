/**
 * Turns a finished (or half finished) job into a ranking and prints it.
 *
 * @typedef {{low: number|null, high: number|null}} Interval
 * @typedef {{label: string, id: string, effort: string|null, name: string, trials: number, completed: number,
 *   failed: number, failures: Record<string, number>, accuracy: number|null, accuracyInterval: Interval,
 *   billExactRate: number|null, latency: ReturnType<typeof summariseLatency>, costPerReceipt: number|null,
 *   costTotal: number|null, tokens: {input: number|null, output: number|null, reasoning: number|null},
 *   rank: number, onFrontier: boolean}} ModelSummary
 * @typedef {{job: Record<string, any>, models: ModelSummary[]}} JobSummary
 */
import { bootstrapInterval, mean, summariseLatency } from './stats.mjs';

const TABLE_WIDTH = 110;
const FORMATS = ['table', 'md', 'csv', 'json'];

// ---------- summary ----------

const isCompleted = (trial) => trial.status === 'completed';
const accuracyOf = (trial) => (isCompleted(trial) && Number.isFinite(trial.score?.accuracy) ? trial.score.accuracy : 0);
const isExact = (trial) => isCompleted(trial) && trial.score?.billExact === true;
const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function countFailures(trials) {
  const failures = {};
  for (const trial of trials) {
    if (isCompleted(trial)) continue;
    const kind = trial.error?.kind ?? 'unknown';
    failures[kind] = (failures[kind] ?? 0) + 1;
  }
  return failures;
}

function scoresByTask(trials) {
  const groups = new Map();
  for (const trial of trials) groups.set(trial.taskId, [...(groups.get(trial.taskId) ?? []), accuracyOf(trial)]);
  return [...groups.values()];
}

function summariseModel(model, unordered) {
  // Files load in any order; a fixed one keeps the bootstrap repeatable.
  const trials = [...unordered].sort((a, b) => compareText(String(a.taskId), String(b.taskId)) || a.attempt - b.attempt);
  const completed = trials.filter(isCompleted);
  const costs = trials.map((trial) => trial.costUsd).filter(Number.isFinite);
  // Money spent on replies that a retry replaced. It belongs in the total, but is not what a receipt costs.
  const replaced = trials.map((trial) => trial.previousCostUsd).filter(Number.isFinite);
  const spending = [...costs, ...replaced];
  const meanTokens = (key) => mean(trials.map((trial) => trial.usage?.[key]));
  return {
    label: model.label,
    id: model.id,
    effort: model.effort ?? null,
    name: model.name ?? model.id,
    trials: trials.length,
    completed: completed.length,
    failed: trials.length - completed.length,
    failures: countFailures(trials),
    accuracy: mean(trials.map(accuracyOf)),
    accuracyInterval: bootstrapInterval(scoresByTask(trials)),
    billExactRate: mean(trials.map((trial) => Number(isExact(trial)))),
    latency: summariseLatency(completed.map((trial) => trial.latencyMs)),
    costPerReceipt: mean(costs),
    costTotal: spending.length === 0 ? null : spending.reduce((sum, cost) => sum + cost, 0),
    tokens: { input: meanTokens('inputTokens'), output: meanTokens('outputTokens'), reasoning: meanTokens('reasoningTokens') },
    rank: 0,
    onFrontier: false,
  };
}

// Rounded so that float noise cannot decide a rank.
const known = (value) => (Number.isFinite(value) ? Number(value.toPrecision(12)) : null);
const higherFirst = (read) => (a, b) => (known(read(b)) ?? -Infinity) - (known(read(a)) ?? -Infinity) || 0;
const lowerFirst = (read) => (a, b) => {
  const [left, right] = [known(read(a)), known(read(b))];
  if (left === null || right === null) return Number(left === null) - Number(right === null);
  return left - right;
};

const ORDER = {
  accuracy: higherFirst((model) => model.accuracy),
  exact: higherFirst((model) => model.billExactRate),
  cost: lowerFirst((model) => model.costPerReceipt),
  latency: lowerFirst((model) => model.latency.p50),
};

/** Best first on accuracy, speed and cost at once: nobody else is as good on all three and better on one. */
function isOnFrontier(model, models) {
  if (model.completed === 0) return false;
  const orders = [ORDER.accuracy, ORDER.latency, ORDER.cost];
  return !models.some((other) => other !== model && other.completed > 0
    && orders.every((order) => order(other, model) <= 0) && orders.some((order) => order(other, model) < 0));
}

/**
 * Sorted copies with `rank` set. Unknown values go last; ties fall to accuracy, exact bills, cost, then speed.
 * @param {ModelSummary[]} models
 * @param {'accuracy'|'exact'|'latency'|'cost'} [sort]
 * @returns {ModelSummary[]}
 */
export function rankModels(models, sort = 'accuracy') {
  if (!Object.hasOwn(ORDER, sort)) {
    throw new Error(`Unknown sort "${sort}". Use one of: ${Object.keys(ORDER).join(', ')}.`);
  }
  const orders = [ORDER[sort], ORDER.accuracy, ORDER.exact, ORDER.cost, ORDER.latency, (a, b) => compareText(a.label, b.label)];
  const compare = (a, b) => {
    for (const order of orders) {
      const result = order(a, b);
      if (result !== 0 && !Number.isNaN(result)) return result;
    }
    return 0;
  };
  return [...models].sort(compare).map((model, index) => ({ ...model, rank: index + 1 }));
}

/**
 * @param {{config: any, trials: any[]}} job what loadJob() returns
 * @returns {JobSummary}
 */
export function summariseJob(job) {
  const config = job.config ?? {};
  const trials = job.trials ?? [];
  const models = new Map((config.models ?? []).map((model) => [model.label, { model, trials: [] }]));
  for (const trial of trials) {
    const { label } = trial.model;
    if (!models.has(label)) models.set(label, { model: trial.model, trials: [] });
    models.get(label).trials.push(trial);
  }
  const summaries = [...models.values()].map((entry) => summariseModel(entry.model, entry.trials));
  const ranked = rankModels(summaries.map((summary) => ({ ...summary, onFrontier: isOnFrontier(summary, summaries) })));
  const taskCount = config.taskIds?.length ?? new Set(trials.map((trial) => trial.taskId)).size;
  return {
    job: {
      name: config.name ?? null,
      startedAt: config.createdAt ?? null,
      adapter: config.adapter ?? null,
      dataset: {
        name: config.dataset?.name ?? null, version: config.dataset?.version ?? null, digest: config.dataset?.digest ?? null,
      },
      promptHash: config.prompt?.hash ?? null,
      attempts: config.attempts ?? null,
      tasks: taskCount,
      trialsPlanned: models.size * taskCount * (config.attempts ?? 1),
      trialsFinished: trials.length,
      costTotal: ranked.some((model) => model.costTotal !== null)
        ? ranked.reduce((sum, model) => sum + (model.costTotal ?? 0), 0) : null,
    },
    models: ranked,
  };
}

// ---------- shared text ----------

const DASH = '-';
const show = (value, format) => (Number.isFinite(value) ? format(value) : DASH);
const percent = (value) => show(value, (number) => (number * 100).toFixed(1));
const wholePercent = (value) => show(value, (number) => `${Math.round(number * 100)}%`);
const seconds = (ms) => show(ms, (number) => (number / 1000).toFixed(number < 100_000 ? 2 : 0));

function money(value) {
  return show(value, (number) => {
    if (number === 0) return '0.00';
    if (number < 0.01) return number.toPrecision(2);
    return number.toFixed(number < 1000 ? 2 : 0);
  });
}

const accuracyCell = ({ accuracy, accuracyInterval: { low, high } }) => (
  low === null || high === null ? percent(accuracy) : `${percent(accuracy)} [${percent(low)}-${percent(high)}]`
);
const spreadCell = ({ mean: centre, stdev }) => (centre === null ? DASH : `${seconds(centre)}±${seconds(stdev)}`);
const failedCell = (model) => `${model.failed}/${model.trials}`;

/** Text from models and files goes to a terminal, so control characters (colours, cursor moves) are removed. */
export const plainText = (value) => String(value).replace(/[\p{Cc}\p{Cf}]+/gu, ' ');

/** Shortens in the middle: the start names the vendor and the end holds the version and effort. */
export function shorten(text, width) {
  if (text.length <= width) return text;
  const tail = Math.ceil((width - 1) / 2);
  return `${text.slice(0, width - 1 - tail)}…${text.slice(text.length - tail)}`;
}

export function wrapText(text, width = TABLE_WIDTH) {
  const lines = [''];
  for (const word of text.split(' ').flatMap((part) => part.match(new RegExp(`.{1,${width}}`, 'gu')) ?? [])) {
    const line = lines.at(-1);
    if (line === '') lines[lines.length - 1] = word;
    else if (line.length + 1 + word.length <= width) lines[lines.length - 1] = `${line} ${word}`;
    else lines.push(word);
  }
  return lines.join('\n');
}

/**
 * Aligned text table. The first left-aligned column gives way when the rows would be too wide.
 * @param {string[]} header
 * @param {string[][]} rows
 * @param {number} flexible index of the column that may be shortened
 */
export function textTable(header, rows, flexible, width = TABLE_WIDTH) {
  const widths = header.map((title, column) => Math.max(title.length, ...rows.map((row) => row[column].length)));
  const total = widths.reduce((sum, size) => sum + size, 0) + 2 * (widths.length - 1);
  if (total > width) widths[flexible] = Math.max(12, widths[flexible] - (total - width));
  const line = (cells) => cells.map((cell, column) => (column === flexible
    ? shorten(cell, widths[column]).padEnd(widths[column]) : cell.padStart(widths[column]))).join('  ').trimEnd();
  return [line(header), widths.map((size) => '-'.repeat(size)).join('  '), ...rows.map(line)].join('\n');
}

const escapeCell = (cell) => plainText(cell).replaceAll('\\', '\\\\').replaceAll('|', '\\|');

export function markdownTable(header, rows, flexible) {
  const line = (cells) => `| ${cells.map(escapeCell).join(' | ')} |`;
  return [line(header), line(header.map((_, column) => (column === flexible ? '---' : '---:'))), ...rows.map(line)].join('\n');
}

const joinNames = (names) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** Says in words how far the accuracy ranking can be trusted. */
export function describeLead(models) {
  if (models.length === 0) return 'No models in this job.';
  const usable = rankModels(models).filter((model) => model.completed > 0);
  if (usable.length === 0) return 'No trial completed, so there is nothing to rank.';
  const [top, ...others] = usable;
  if (others.length === 0) return `Only one model gave results (${top.label}), so there is nothing to rank it against.`;
  if (top.accuracyInterval.low === null) return 'Too few receipts for an accuracy interval, so this ranking shows a hint, not a result.';
  const close = others.filter((model) => (model.accuracyInterval.high ?? 1) >= top.accuracyInterval.low);
  if (close.length === 0) return `${top.label} leads on accuracy: its interval does not overlap with that of any other model.`;
  return `Too close to call: the accuracy intervals of ${joinNames([top, ...close].map((model) => model.label))} overlap, so this run does not show which is most accurate.`;
}

function describeJob(job) {
  const dataset = [job.dataset.name, job.dataset.version].filter(Boolean).join(' ');
  return [
    job.name && `Job ${job.name}`,
    dataset && `dataset ${dataset}`,
    `${job.tasks} receipt${job.tasks === 1 ? '' : 's'}`,
    job.attempts && `${job.attempts} attempt${job.attempts === 1 ? '' : 's'} each`,
    job.promptHash && `prompt ${String(job.promptHash).replace(/^sha256[:-]/, '').slice(0, 8)}`,
    job.costTotal !== null && `cost $${money(job.costTotal)}`,
  ].filter(Boolean).join(', ');
}

/** What a reader must know before trusting the numbers. */
export function jobWarnings(job) {
  const warnings = [];
  if (job.adapter === 'mock') warnings.push('MADE-UP NUMBERS: this job used the mock adapter. No model was called.');
  if (job.adapter === 'oracle') warnings.push('This job used the oracle adapter, which returns the expected answers. No model was called.');
  if (job.trialsFinished < job.trialsPlanned) {
    warnings.push(`INCOMPLETE: ${job.trialsFinished} of ${job.trialsPlanned} trials finished, so models may not have seen the same receipts.`);
  }
  return warnings;
}

const failureNotes = (models) => models.filter((model) => model.failed > 0).map((model) => (
  `${model.label} failed: ${Object.entries(model.failures).map(([kind, count]) => `${count} ${kind}`).join(', ')}.`
));

const NOTES = [
  'Accuracy is a percentage with its 95% interval; failed trials count as 0.',
  'Times are seconds for completed trials.',
  '* = no other model here is at least as accurate, fast and cheap, and better on one of them.',
];

const HEADER = ['#', 'model', 'accuracy [95%]', 'exact', 'p50 s', 'p95 s', 'mean±sd s', '$/1k', 'failed'];

const toRow = (model) => [
  String(model.rank),
  `${plainText(model.label)}${model.onFrontier ? ' *' : ''}`,
  accuracyCell(model),
  wholePercent(model.billExactRate),
  seconds(model.latency.p50),
  seconds(model.latency.p95),
  spreadCell(model.latency),
  money(model.costPerReceipt === null ? null : model.costPerReceipt * 1000),
  failedCell(model),
];

function renderTable({ job, models }) {
  const wrap = (lines) => lines.map((line) => wrapText(plainText(line)));
  return `${[
    ...wrap([describeJob(job), ...jobWarnings(job)]),
    '',
    textTable(HEADER, models.map(toRow), 1),
    '',
    ...wrap([describeLead(models), ...failureNotes(models), NOTES.join(' ')]),
  ].join('\n')}\n`;
}

function renderMarkdown({ job, models }) {
  const header = ['#', 'Model', 'Accuracy % [95%]', 'Exact bills', 'p50 (s)', 'p95 (s)', 'Mean ± sd (s)', 'Cost per 1k receipts ($)', 'Failed'];
  const text = (value) => plainText(value).replace(/[*_`<>[\]|]/g, '\\$&');
  const rows = models.map((model) => toRow(model).map((cell, column) => (column === 1 ? cell.replace(/ \*$/, ' ★') : cell)));
  return `${[
    `# ${text(job.name ?? 'ReceiptBench report')}`,
    text(describeJob(job)),
    ...jobWarnings(job).map((warning) => `> **${text(warning)}**`),
    markdownTable(header, rows, 1),
    text(describeLead(models)),
    ...failureNotes(models).map(text),
    NOTES.join(' ').replace('* =', '★ ='),
  ].join('\n\n')}\n`;
}

const CSV_COLUMNS = {
  rank: (model) => model.rank,
  label: (model) => model.label,
  id: (model) => model.id,
  effort: (model) => model.effort,
  name: (model) => model.name,
  trials: (model) => model.trials,
  completed: (model) => model.completed,
  failed: (model) => model.failed,
  accuracy: (model) => model.accuracy,
  accuracy_low: (model) => model.accuracyInterval.low,
  accuracy_high: (model) => model.accuracyInterval.high,
  bill_exact_rate: (model) => model.billExactRate,
  latency_p50_ms: (model) => model.latency.p50,
  latency_p95_ms: (model) => model.latency.p95,
  latency_mean_ms: (model) => model.latency.mean,
  latency_stdev_ms: (model) => model.latency.stdev,
  latency_min_ms: (model) => model.latency.min,
  latency_max_ms: (model) => model.latency.max,
  cost_per_receipt_usd: (model) => model.costPerReceipt,
  cost_total_usd: (model) => model.costTotal,
  input_tokens: (model) => model.tokens.input,
  output_tokens: (model) => model.tokens.output,
  reasoning_tokens: (model) => model.tokens.reasoning,
  on_frontier: (model) => model.onFrontier,
  adapter: (model, job) => job.adapter,
};

function csvCell(value) {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function renderCsv({ job, models }) {
  const rows = models.map((model) => Object.values(CSV_COLUMNS).map((read) => csvCell(read(model, job))).join(','));
  return `${[Object.keys(CSV_COLUMNS).join(','), ...rows].join('\n')}\n`;
}

/**
 * Prints models in the order they have in the summary; use rankModels() first for another sort.
 * @param {JobSummary} summary
 * @param {'table'|'md'|'csv'|'json'} [format]
 * @returns {string}
 */
export function renderReport(summary, format = 'table') {
  if (format === 'table') return renderTable(summary);
  if (format === 'md') return renderMarkdown(summary);
  if (format === 'csv') return renderCsv(summary);
  if (format === 'json') return `${JSON.stringify(summary, null, 2)}\n`;
  throw new Error(`Unknown format "${format}". Use one of: ${FORMATS.join(', ')}.`);
}

// ---------- one trial ----------

const quote = (value) => (value === null || value === undefined ? 'nothing' : JSON.stringify(plainText(value)));
const amount = (value) => (Number.isFinite(value) ? value.toFixed(2) : 'nothing');
const describeLine = (line) => `${quote(line.item)} x${line.quantity ?? 1} ${amount(line.price)}`;

function itemMismatches({ matched = [], missing = [], extra = [] }) {
  const wrong = matched.flatMap(({ expected, actual, priceOk, quantityOk, nameScore }) => {
    const parts = [
      !priceOk && `price expected ${amount(expected.price)}, got ${amount(actual.price)}`,
      !quantityOk && `quantity expected ${expected.quantity ?? 1}, got ${actual.quantity ?? 1}`,
      nameScore < 1 && `name read as ${quote(actual.item)}`,
    ].filter(Boolean);
    return parts.length === 0 ? [] : [`item ${quote(expected.item)}: ${parts.join('; ')}`];
  });
  return [
    ...wrong,
    ...missing.map((line) => `missing item: ${describeLine(line)}`),
    ...extra.map((line) => `extra item: ${describeLine(line)}`),
  ];
}

function fieldMismatches(fields = {}) {
  const text = (value) => (typeof value === 'number' ? amount(value) : quote(value));
  return Object.entries(fields)
    .filter(([name, field]) => name !== 'items' && field.applies && field.score < 1)
    .map(([name, field]) => `${name}: expected ${text(field.expected)}, got ${text(field.actual)}`);
}

function renderTrial(trial) {
  const facts = [
    `${percent(accuracyOf(trial))}% accurate`,
    isExact(trial) ? 'bill exact' : 'bill not exact',
    Number.isFinite(trial.latencyMs) && `${seconds(trial.latencyMs)} s`,
    Number.isFinite(trial.costUsd) && `$${money(trial.costUsd)}`,
  ].filter(Boolean).join(', ');
  const heading = `${trial.taskId}  ${trial.model?.label}  attempt ${trial.attempt}: `;
  // A failed trial has no answer to compare, so listing every field as missing would only be noise.
  if (!isCompleted(trial)) {
    const status = trial.error?.httpStatus ? ` ${trial.error.httpStatus}` : '';
    return `${plainText(heading)}FAILED\n  ${trial.error?.kind ?? 'unknown'}${status}: ${plainText(trial.error?.message ?? 'no message')}`;
  }
  const mismatches = [...itemMismatches(trial.score?.items ?? {}), ...fieldMismatches(trial.score?.fields)];
  const lines = mismatches.length > 0 ? mismatches : ['no mismatches'];
  return [plainText(heading) + facts, ...lines.map((line) => `  ${line}`)].join('\n');
}

/**
 * For `show`: what each trial got wrong, and nothing it got right.
 * @param {any[]} trials
 * @returns {string}
 */
export function renderTrialDetail(trials) {
  if (!Array.isArray(trials) || trials.length === 0) return 'No trials match.\n';
  return `${trials.map(renderTrial).join('\n\n')}\n`;
}

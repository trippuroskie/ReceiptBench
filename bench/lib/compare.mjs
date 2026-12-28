/** Puts two job summaries side by side, and says when that is not a fair thing to do. */
import { jobWarnings, markdownTable, plainText, textTable, wrapText } from './report.mjs';

const difference = (a, b) => (Number.isFinite(a) && Number.isFinite(b) ? b - a : null);

function findWarnings(a, b) {
  const warnings = [];
  if (a.dataset.digest === null || a.dataset.digest !== b.dataset.digest) {
    warnings.push('The jobs ran on different receipts (dataset digests differ), so their scores cannot be compared directly.');
  }
  if ((a.adapter === 'openrouter') !== (b.adapter === 'openrouter')) {
    warnings.push('Only one of the jobs called real models.');
  }
  if (a.promptHash !== b.promptHash) {
    warnings.push('The prompts differ, so a change may come from the prompt and not from the model.');
  }
  if (a.attempts !== b.attempts) {
    warnings.push(`The number of attempts differs (${a.attempts} and ${b.attempts}), so one side is less certain.`);
  }
  for (const [name, job] of [['A', a], ['B', b]]) {
    warnings.push(...jobWarnings(job).map((warning) => `Job ${name}: ${warning}`));
  }
  return warnings;
}

/**
 * Deltas are B minus A. The jobs stay comparable when only the prompt or the attempts differ,
 * because comparing prompts on the same receipts is a main use of this command.
 * @param {import('./report.mjs').JobSummary} summaryA
 * @param {import('./report.mjs').JobSummary} summaryB
 */
export function compareJobs(summaryA, summaryB) {
  const [jobA, jobB] = [summaryA.job, summaryB.job];
  const byLabel = new Map(summaryB.models.map((model) => [model.label, model]));
  const labelsA = new Set(summaryA.models.map((model) => model.label));
  const sameReceipts = jobA.dataset.digest !== null && jobA.dataset.digest === jobB.dataset.digest;
  const sameSource = (jobA.adapter === 'openrouter') === (jobB.adapter === 'openrouter');
  return {
    comparable: sameReceipts && sameSource,
    warnings: findWarnings(jobA, jobB),
    jobs: { a: jobA.name, b: jobB.name },
    rows: summaryA.models.filter((model) => byLabel.has(model.label)).map((a) => {
      const b = byLabel.get(a.label);
      return {
        label: a.label,
        a,
        b,
        delta: {
          accuracy: difference(a.accuracy, b.accuracy),
          billExactRate: difference(a.billExactRate, b.billExactRate),
          p50: difference(a.latency.p50, b.latency.p50),
          p95: difference(a.latency.p95, b.latency.p95),
          costPerReceipt: difference(a.costPerReceipt, b.costPerReceipt),
        },
      };
    }),
    onlyInA: summaryA.models.map((model) => model.label).filter((label) => !byLabel.has(label)),
    onlyInB: summaryB.models.map((model) => model.label).filter((label) => !labelsA.has(label)),
  };
}

/** True when both accuracy intervals are known and apart; anything else may be chance. */
function isClearChange({ a, b }) {
  const [left, right] = [a.accuracyInterval, b.accuracyInterval];
  if ([left.low, left.high, right.low, right.high].some((end) => !Number.isFinite(end))) return false;
  return left.high < right.low || right.high < left.low;
}

function changeCell(a, b, scale, digits) {
  const show = (value) => (Number.isFinite(value) ? (value * scale).toFixed(digits) : '-');
  const delta = difference(a, b);
  if (delta === null) return `${show(a)}→${show(b)}`;
  const change = (delta * scale).toFixed(digits);
  const signed = Number(change) === 0 ? '=' : `${delta > 0 ? '+' : ''}${change}`;
  return `${show(a)}→${show(b)} (${signed})`;
}

const HEADER = ['model', 'accuracy %', 'exact %', 'p50 s', 'p95 s', '$/1k'];

const toRow = (row) => [
  plainText(row.label),
  `${changeCell(row.a.accuracy, row.b.accuracy, 100, 1)}${isClearChange(row) ? '' : ' ~'}`,
  changeCell(row.a.billExactRate, row.b.billExactRate, 100, 0),
  changeCell(row.a.latency.p50, row.b.latency.p50, 0.001, 1),
  changeCell(row.a.latency.p95, row.b.latency.p95, 0.001, 1),
  changeCell(row.a.costPerReceipt, row.b.costPerReceipt, 1000, 2),
];

/**
 * @param {ReturnType<typeof compareJobs>} comparison
 * @param {'table'|'md'|'json'} [format]
 * @returns {string}
 */
export function renderComparison(comparison, format = 'table') {
  if (format === 'json') return `${JSON.stringify(comparison, null, 2)}\n`;
  if (format !== 'table' && format !== 'md') throw new Error(`Unknown format "${format}". Use one of: table, md, json.`);
  const { jobs, rows, warnings, onlyInA, onlyInB } = comparison;
  const markdown = format === 'md';
  const text = (line) => (markdown ? plainText(line).replace(/[*_`<>[\]|]/g, '\\$&') : wrapText(plainText(line)));
  const only = (name, labels) => (labels.length > 0 ? [`Only in ${name}: ${labels.join(', ')}.`] : []);
  const cells = rows.map(toRow);
  const table = markdown ? markdownTable(HEADER, cells, 0) : textTable(HEADER, cells, 0);
  return `${[
    text(`A = ${jobs?.a ?? 'first job'}, B = ${jobs?.b ?? 'second job'}. Each cell is A→B (change).`),
    ...warnings.map((warning) => text(`Warning: ${warning}`)),
    rows.length > 0 ? table : 'No model is in both jobs.',
    ...(rows.length > 0 ? [text('~ = the accuracy intervals overlap or are unknown, so the change may be chance.')] : []),
    ...[...only('A', onlyInA), ...only('B', onlyInB)].map(text),
  ].join('\n\n')}\n`;
}

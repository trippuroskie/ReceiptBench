import { parseArgs } from 'node:util';

/** A mistake in how the command was called. The CLI turns it into exit code 2. */
export class UsageError extends Error {
  /** @param {string} message @param {string} [hint] */
  constructor(message, hint) {
    super(message);
    this.name = 'UsageError';
    this.hint = hint ?? null;
  }
}

const FORMATS = ['table', 'md', 'csv', 'json'];
const SORTS = ['accuracy', 'exact', 'latency', 'cost'];

const jobsDir = { flag: 'jobs-dir', short: 'o', arg: 'dir', default: 'jobs', help: 'Where jobs are saved' };
const sort = { flag: 'sort', arg: 'key', choices: SORTS, help: 'Rank by accuracy, exact, latency or cost' };
const yes = { flag: 'yes', short: 'y', bool: true, help: 'Skip the cost confirmation' };
const format = (choices) => ({ flag: 'format', arg: 'format', choices, default: 'table', help: `One of ${choices.join(', ')}` });

/**
 * @typedef {{flag:string, short?:string, arg?:string, bool?:boolean, many?:boolean, type?:'int'|'number', min?:number,
 *   choices?:string[], default?:string, help:string}} Option
 * @type {Record<string, {summary:string, positionals:string[], optional?:string[], options:Option[], notes?:string[]}>}
 */
export const COMMANDS = {
  run: {
    summary: 'Run models over a dataset and rank them',
    positionals: [],
    options: [
      { flag: 'dataset', short: 'd', arg: 'name|path', default: 'starter', help: 'Dataset to use' },
      { flag: 'model', short: 'm', arg: 'id[@effort]', many: true, help: 'Model to run; repeat or separate with commas (default: all in models.json)' },
      { flag: 'models-file', arg: 'file', help: 'Model list to use instead of models.json' },
      { flag: 'attempts', short: 'k', arg: 'n', type: 'int', min: 1, default: '3', help: 'Attempts per model and receipt' },
      { flag: 'concurrency', short: 'n', arg: 'n', type: 'int', min: 1, default: '4', help: 'Trials running at once' },
      { flag: 'retries', short: 'r', arg: 'n', type: 'int', min: 0, default: '2', help: 'Retries for network errors, timeouts, 408, 429 and 5xx' },
      { flag: 'limit', short: 'l', arg: 'n', type: 'int', min: 1, help: 'Use only the first n receipts' },
      { flag: 'include', short: 'i', arg: 'glob', many: true, help: 'Only receipts whose id matches' },
      { flag: 'exclude', short: 'x', arg: 'glob', many: true, help: 'Skip receipts whose id matches' },
      { flag: 'job-name', arg: 'name', help: 'Name of the job folder (default: date and time)' },
      jobsDir,
      { flag: 'prompt', arg: 'file', help: 'Prompt file (default: prompts/bill-split-v1.txt)' },
      { flag: 'max-tokens', arg: 'n', type: 'int', min: 1, default: '4096', help: 'Reply limit, reasoning included' },
      { flag: 'timeout', arg: 'seconds', type: 'number', min: 0.001, default: '90', help: 'Time limit per request' },
      { flag: 'json-mode', bool: true, help: 'Ask the provider for a JSON object' },
      { flag: 'adapter', arg: 'name', choices: ['openrouter', 'mock', 'oracle'], default: 'openrouter', help: 'openrouter (paid), mock (made-up results) or oracle (perfect answers)' },
      { flag: 'max-cost', arg: 'usd', type: 'number', min: 0, default: '1.00', help: 'Stop before the job would cost more than this' },
      { flag: 'dry-run', bool: true, help: 'Print the plan and its cost, then stop; needs no key' },
      yes,
      sort,
    ],
  },
  resume: {
    summary: 'Finish a job that stopped early',
    positionals: ['job'],
    options: [
      { flag: 'retry-errors', bool: true, help: 'Also run the trials that ended in an error again' },
      { flag: 'max-cost', arg: 'usd', type: 'number', min: 0, help: 'New cap for the whole job, counting what it has already spent' },
      yes,
      jobsDir,
      sort,
    ],
  },
  report: {
    summary: 'Print the ranking of a saved job',
    positionals: ['job'],
    options: [sort, format(FORMATS), { flag: 'out', arg: 'file', help: 'Write to a file instead of the terminal' }, jobsDir],
  },
  show: {
    summary: 'Show what each trial got wrong',
    positionals: ['job'],
    options: [
      { flag: 'model', short: 'm', arg: 'id[@effort]', many: true, help: 'Only these models (part of the name is enough)' },
      { flag: 'task', short: 't', arg: 'glob', many: true, help: 'Only receipts whose id matches' },
      jobsDir,
    ],
  },
  compare: {
    summary: 'Compare two saved jobs, model by model',
    positionals: ['jobA', 'jobB'],
    options: [format(['table', 'md', 'json']), jobsDir],
  },
  check: {
    summary: 'Check that a dataset is well formed',
    positionals: [],
    optional: ['dataset'],
    options: [],
  },
  models: {
    summary: 'List the models in models.json',
    positionals: [],
    options: [
      { flag: 'check', bool: true, help: 'Compare them with the public list on OpenRouter: still there, takes images, same prices (free, needs no key)' },
      { flag: 'models-file', arg: 'file', help: 'Model list to use instead of models.json' },
    ],
  },
};

const camel = (flag) => flag.replace(/-(\w)/g, (_, c) => c.toUpperCase());

function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length];
}

const letters = (word) => [...word].sort().join('');

/** Closest candidate to a mistyped word, or null when nothing is close. */
export function closest(word, candidates) {
  const far = (candidate) => {
    if (candidate.startsWith(word) && word.length > 2) return 0;
    return letters(word) === letters(candidate) ? 1 : distance(word, candidate);
  };
  const ranked = candidates
    .map((candidate) => ({ candidate, d: far(candidate) }))
    .sort((a, b) => a.d - b.d);
  return ranked.length && ranked[0].d <= Math.ceil(word.length / 3) ? ranked[0].candidate : null;
}

function readValue(option, raw) {
  const name = `--${option.flag}`;
  if (raw.trim() === '') throw new UsageError(`${name} needs a value`);
  if (option.choices && !option.choices.includes(raw)) {
    throw new UsageError(`${name} must be one of ${option.choices.join(', ')}, got "${raw}"`);
  }
  if (!option.type) return raw;
  const value = Number(raw);
  if (!Number.isFinite(value) || (option.type === 'int' && !Number.isInteger(value))) {
    throw new UsageError(`${name} must be a ${option.type === 'int' ? 'whole number' : 'number'}, got "${raw}"`);
  }
  if (option.min !== undefined && value < option.min) {
    throw new UsageError(`${name} must be ${option.min === 0.001 ? 'above 0' : `${option.min} or more`}, got "${raw}"`);
  }
  return value;
}

/**
 * @param {string[]} argv arguments after `node cli.mjs`
 * @returns {{command:string|null, help:boolean, options:Record<string, any>, positionals:string[]}}
 */
export function parseCommandLine(argv) {
  const [first, ...rest] = argv;
  if (first === undefined || first === '--help' || first === '-h') return { command: null, help: true, options: {}, positionals: [] };
  if (first === 'help') {
    const known = rest[0] && COMMANDS[rest[0]] ? rest[0] : null;
    return { command: known, help: true, options: {}, positionals: [] };
  }
  if (!Object.hasOwn(COMMANDS, first)) {
    const guess = closest(first, Object.keys(COMMANDS));
    throw new UsageError(
      first.startsWith('-') ? `Put the command before its flags, for example: run ${first}` : `Unknown command "${first}"`,
      guess ? `Did you mean "${guess}"?` : `Commands: ${Object.keys(COMMANDS).join(', ')}`,
    );
  }
  const spec = COMMANDS[first];
  const config = { help: { type: 'boolean', short: 'h' } };
  for (const o of spec.options) {
    config[o.flag] = { type: o.bool ? 'boolean' : 'string', ...(o.short && { short: o.short }), ...(o.many && { multiple: true }) };
  }
  let parsed;
  try {
    parsed = parseArgs({ args: rest, options: config, allowPositionals: true, strict: true });
  } catch (error) {
    if (error.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
      const flag = /'(-[^']*)'/.exec(error.message)?.[1] ?? '';
      const guess = closest(flag.replace(/^-+/, ''), Object.keys(config));
      throw new UsageError(`Unknown flag ${flag} for "${first}"`, guess ? `Did you mean --${guess}?` : `See: ${first} --help`);
    }
    if (String(error.code).startsWith('ERR_PARSE_ARGS')) throw new UsageError(error.message.split('\n')[0], `See: ${first} --help`);
    throw error;
  }
  if (parsed.values.help) return { command: first, help: true, options: {}, positionals: [] };

  const options = {};
  for (const o of spec.options) {
    const raw = parsed.values[o.flag] ?? o.default;
    if (o.bool) options[camel(o.flag)] = Boolean(raw);
    else if (o.many) options[camel(o.flag)] = (raw ?? []).flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean);
    else options[camel(o.flag)] = raw === undefined ? null : readValue(o, raw);
  }
  const max = spec.positionals.length + (spec.optional?.length ?? 0);
  if (parsed.positionals.length < spec.positionals.length) {
    const missing = spec.positionals.slice(parsed.positionals.length).map((p) => `<${p}>`).join(' ');
    throw new UsageError(`"${first}" needs ${missing}`, `See: ${first} --help`);
  }
  if (parsed.positionals.length > max) {
    throw new UsageError(`Unexpected argument "${parsed.positionals[max]}" for "${first}"`, `See: ${first} --help`);
  }
  return { command: first, help: false, options, positionals: parsed.positionals };
}

function wrap(text, width, indent) {
  const lines = [''];
  for (const word of text.split(' ')) {
    const line = lines[lines.length - 1];
    if (line && line.length + word.length + 1 > width) lines.push(word);
    else lines[lines.length - 1] = line ? `${line} ${word}` : word;
  }
  return lines.join(`\n${' '.repeat(indent)}`);
}

/** @param {string|null} command @param {string} program */
export function helpText(command, program = 'node bench/cli.mjs') {
  if (!command) {
    const names = Object.keys(COMMANDS);
    const lines = names.map((name) => `  ${name.padEnd(10)}${COMMANDS[name].summary}`);
    return [
      'ReceiptBench: test vision models on receipts and rank them on accuracy, speed and cost.',
      '', `Usage: ${program} <command> [flags]`, '', 'Commands:', ...lines, '',
      `Flags of a command: ${program} <command> --help`,
      `Try it for free:    ${program} run --adapter mock`, '',
      'Exit codes: 0 ok, 1 failure, 2 wrong usage or not confirmed, 3 stopped early (resume it), 130 interrupted.', '',
    ].join('\n');
  }
  const spec = COMMANDS[command];
  const places = [...spec.positionals.map((p) => `<${p}>`), ...(spec.optional ?? []).map((p) => `[${p}]`)];
  const rows = [...spec.options, { flag: 'help', short: 'h', bool: true, help: 'Show this help' }].map((o) => {
    const left = `${o.short ? `-${o.short}, ` : '    '}--${o.flag}${o.bool ? '' : ` <${o.arg}>`}`;
    const text = `${o.help}${o.default ? ` (default: ${o.default})` : ''}`;
    return `  ${left.padEnd(30)}${wrap(text, 68, 32)}`;
  });
  return [spec.summary, '', `Usage: ${[program, command, ...places].join(' ')} [flags]`, '', 'Flags:', ...rows, ''].join('\n');
}

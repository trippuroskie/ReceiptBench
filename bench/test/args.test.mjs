import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { COMMANDS, UsageError, helpText, parseCommandLine } from '../lib/args.mjs';
import { getApiKey, parseEnv } from '../lib/env.mjs';
import { tempDir } from './fixtures.mjs';

const usage = (argv, pattern) => assert.throws(() => parseCommandLine(argv), (error) => {
  assert.ok(error instanceof UsageError, error.stack);
  assert.match(`${error.message} ${error.hint}`, pattern);
  return true;
});

test('run has the documented defaults', () => {
  const { command, options } = parseCommandLine(['run']);
  assert.equal(command, 'run');
  assert.deepEqual(options, {
    dataset: 'starter', model: [], modelsFile: null, attempts: 3, concurrency: 4, retries: 2, limit: null, include: [], exclude: [],
    jobName: null, jobsDir: 'jobs', prompt: null, maxTokens: 4096, timeout: 90, jsonMode: false, adapter: 'openrouter', maxCost: 1,
    dryRun: false, yes: false, sort: null,
  });
});

test('models can be repeated and separated by commas', () => {
  const { options } = parseCommandLine(['run', '-m', 'a/b,c/d@low', '--model', 'e/f:free', '-k', '5', '--max-cost=0.25', '-y']);
  assert.deepEqual(options.model, ['a/b', 'c/d@low', 'e/f:free']);
  assert.equal(options.attempts, 5);
  assert.equal(options.maxCost, 0.25);
  assert.equal(options.yes, true);
});

test('mistakes are usage errors with a hint', () => {
  usage(['run', '--modle', 'x'], /Unknown flag --modle.*--model\?/);
  usage(['rnu'], /Did you mean "run"/);
  usage(['--yes', 'run'], /command before its flags/);
  usage(['constructor'], /Unknown command/);
  usage(['run', '-k', '0'], /1 or more/);
  usage(['run', '-k', '1.5'], /whole number/);
  usage(['run', '--max-cost', 'lots'], /must be a number/);
  usage(['run', '--max-cost', ''], /needs a value/);
  usage(['run', '--timeout', '0'], /above 0/);
  usage(['run', '--adapter', 'openai'], /openrouter, mock, oracle/);
  usage(['run', 'starter'], /Unexpected argument "starter"/);
  usage(['run', '--dataset'], /argument missing/);
  usage(['compare', 'one'], /needs <jobB>/);
  usage(['report'], /needs <job>/);
});

test('every command has help that lists its flags', () => {
  assert.equal(parseCommandLine([]).help, true);
  for (const [name, spec] of Object.entries(COMMANDS)) {
    assert.deepEqual(parseCommandLine([name, '--help']), { command: name, help: true, options: {}, positionals: [] });
    for (const { flag } of spec.options) assert.match(helpText(name), new RegExp(`--${flag}\\b`));
    assert.match(helpText(null), new RegExp(`\\b${name}\\b`));
  }
});

test('env files allow comments, export and quotes', () => {
  assert.deepEqual(parseEnv('# note\nexport A=1 # one\nB="two # 2"\r\nC=\'3\'\nnot a line\n'), { A: '1', B: 'two # 2', C: '3' });
});

test('the key comes from the environment, then .env.local, and never from the placeholder', async (t) => {
  const cwd = await tempDir(t);
  assert.equal(getApiKey({ env: {}, cwd }), null);
  await writeFile(path.join(cwd, '.env.local'), 'OPENROUTER_API_KEY=sk-or-v1-your-key-here\n');
  assert.equal(getApiKey({ env: {}, cwd }), null);
  await writeFile(path.join(cwd, '.env.local'), 'OPENROUTER_API_KEY="from-file"\n');
  assert.equal(getApiKey({ env: {}, cwd }), 'from-file');
  assert.equal(getApiKey({ env: { OPENROUTER_API_KEY: ' from-env\n' }, cwd }), 'from-env');
});

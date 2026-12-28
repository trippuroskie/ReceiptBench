import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { main } from '../cli.mjs';
import { KEY, completion, startServer, tempRoot } from './fixtures.mjs';

const CLI = fileURLToPath(new URL('../cli.mjs', import.meta.url));

function capture() {
  const stream = new PassThrough();
  let text = '';
  stream.on('data', (chunk) => { text += chunk; });
  return { stream, read: () => text };
}

/** Runs the CLI in this process, in its own root. `typed` stands for a terminal where that is typed. */
async function cli(root, argv, { typed, env = {}, baseUrl = 'http://127.0.0.1:1' } = {}) {
  const [out, err] = [capture(), capture()];
  const stdin = new PassThrough();
  if (typed !== undefined) {
    stdin.isTTY = true;
    stdin.write(typed);
  }
  const code = await main(argv, {
    root, cwd: root, env, stdin, stdout: out.stream, stderr: err.stream,
    adapterOptions: { baseUrl, sleepScale: 0 }, runOptions: { backoff: { baseMs: 1, maxMs: 2 } },
  });
  await new Promise((resolve) => { setImmediate(resolve); });
  return { code, out: out.read(), err: err.read() };
}

test('a free run, then report, show and compare', async (t) => {
  const root = await tempRoot(t);
  const run = await cli(root, ['run', '--adapter', 'mock', '--job-name', 'one', '-k', '2']);
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /acme\/smart@low/);
  assert.match(run.out, /MADE-UP/);
  assert.match(run.err, /\[8\/8\]/);
  assert.equal((await cli(root, ['run', '--adapter', 'mock', '--job-name', 'two', '-k', '1'])).code, 0);

  const json = await cli(root, ['report', 'one', '--format', 'json', '--sort', 'cost']);
  assert.equal(JSON.parse(json.out).models[0].label, 'acme/fast');
  assert.equal((await cli(root, ['report', 'jobs/one', '--format', 'md', '--out', 'reports/one.md'])).code, 0);
  assert.match(await readFile(path.join(root, 'reports/one.md'), 'utf8'), /^# one/);
  const show = await cli(root, ['show', 'one', '-m', 'fast', '-t', '*-a']);
  assert.match(show.out, /task-a {2}acme\/fast/);
  assert.doesNotMatch(show.out, /smart|task-b/);
  assert.equal((await cli(root, ['show', 'one', '-m', 'nope'])).code, 2);
  assert.match((await cli(root, ['compare', 'one', 'two'])).out, /attempts differs/);
  const missing = await cli(root, ['report', 'three']);
  assert.deepEqual([missing.code, /one, two/.test(missing.err)], [2, true]);
  assert.match((await cli(root, ['resume', 'one'])).err, /Nothing left to run/);
  assert.equal((await cli(root, ['run', '--adapter', 'mock', '--job-name', 'one'])).code, 2);
});

test('check, models and help', async (t) => {
  const root = await tempRoot(t);
  assert.deepEqual(await cli(root, ['check']), { code: 0, out: '2 tasks, no problems.\n', err: '' });
  assert.equal((await cli(root, ['check', 'nope'])).code, 2);
  assert.match((await cli(root, ['models'])).out, /acme\/smart +Smart +low +\$2 +\$20/);
  assert.equal((await cli(root, ['run', '--help'])).code, 0);
  assert.equal((await cli(root, ['run', '--bogus'])).code, 2);
});

test('a dry run shows the cost, needs no key, sends nothing and saves nothing', async (t) => {
  const root = await tempRoot(t);
  const { code, out } = await cli(root, ['run', '--dry-run']);
  assert.equal(code, 0);
  assert.match(out, /At most/);
  assert.match(out, /Cap: \$1\.00/);
  assert.ok(!existsSync(path.join(root, 'jobs')));
});

test('a paid run without a terminal needs --yes', async (t) => {
  const root = await tempRoot(t);
  const server = await startServer(t, () => ({ json: completion() }));
  const refused = await cli(root, ['run'], { env: { OPENROUTER_API_KEY: KEY }, baseUrl: server.baseUrl });
  assert.equal(refused.code, 2);
  assert.match(refused.err, /--yes/);
  assert.equal(server.requests.length, 0);
  assert.ok(!existsSync(path.join(root, 'jobs')));
  assert.match((await cli(root, ['run', '--yes'])).err, /No OpenRouter key/);
});

test('a paid run asks first, and only a yes starts it', async (t) => {
  const root = await tempRoot(t);
  const server = await startServer(t, () => ({ json: completion() }));
  const options = { env: { OPENROUTER_API_KEY: KEY }, baseUrl: server.baseUrl };
  for (const typed of ['n\n', '\n']) {
    const { code, err } = await cli(root, ['run'], { ...options, typed });
    assert.equal(code, 2);
    assert.match(err, /Nothing was run/);
  }
  assert.equal(server.requests.length, 0);
  const yes = await cli(root, ['run', '-k', '1'], { ...options, typed: 'y\n' });
  assert.equal(yes.code, 0, yes.err);
  assert.equal(server.requests.length, 4);
});

test('a budget stop exits 3 and says how to go on; the key is in no file and no output', async (t) => {
  const root = await tempRoot(t);
  const server = await startServer(t, () => ({ json: completion(undefined, { usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.03 } }) }));
  const options = { env: { OPENROUTER_API_KEY: KEY }, baseUrl: server.baseUrl };
  const run = await cli(root, ['run', '-y', '-m', 'acme/fast', '--max-cost', '0.1', '--job-name', 'capped'], options);
  assert.equal(run.code, 3);
  assert.match(run.err, /resume jobs\/capped --max-cost/);
  assert.equal((await cli(root, ['resume', 'capped', '--max-cost', '1'], options)).code, 2);
  const resumed = await cli(root, ['resume', 'capped', '--max-cost', '1', '-y'], options);
  assert.equal(resumed.code, 0, resumed.err);
  assert.match(resumed.err, /Already spent/);
  assert.equal(server.requests.length, 6);
  let saved = '';
  for (const file of await readdir(path.join(root, 'jobs'), { recursive: true })) {
    if (/\.\w+$/.test(file)) saved += await readFile(path.join(root, 'jobs', file), 'utf8').catch(() => '');
  }
  assert.match(saved, /Acme Cloud/);
  assert.ok(![saved, run.err, run.out, resumed.err, resumed.out].some((text) => text.includes('test0123')));
});

test('a job where nothing worked exits 1; a refused key exits 3', async (t) => {
  const root = await tempRoot(t);
  const bad = await startServer(t, ({ model }) => ({ status: model === 'acme/fast' ? 404 : 401, json: { error: { message: 'No' } } }));
  const options = { env: { OPENROUTER_API_KEY: KEY }, baseUrl: bad.baseUrl };
  assert.equal((await cli(root, ['run', '-y', '-m', 'acme/fast'], options)).code, 1);
  assert.equal((await cli(root, ['run', '-y', '-m', 'acme/smart', '--job-name', 'refused'], options)).code, 3);
});

test('Ctrl-C exits 130 and the job can be resumed', async (t) => {
  const root = await tempRoot(t);
  const args = [CLI, 'run', '--adapter', 'mock', '-d', path.join(root, 'datasets/starter'), '-m', 'acme/fast', '-k', '500', '-n', '1', '--job-name', 'cut'];
  const child = spawn(process.execPath, args, { cwd: root, stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  child.stderr.on('data', (chunk) => { if (String(chunk).includes('[')) child.kill('SIGINT'); });
  const code = await new Promise((resolve) => { child.once('exit', resolve); });
  assert.equal(code, 130);
  assert.ok(!existsSync(path.join(root, 'jobs/cut/job.lock')));
  const resumed = await cli(root, ['resume', 'cut']);
  assert.equal(resumed.code, 0, resumed.err);
  assert.match(resumed.err, /\[1000\/1000\]/);
});
